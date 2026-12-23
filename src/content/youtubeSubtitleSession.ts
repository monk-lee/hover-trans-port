import { createRequestId } from "../shared/requestId";
import {
  getCurrentYouTubeVideoId,
  getNativeSubtitleButton,
  isYouTubeHost,
  readActiveCaptionTrack,
  readYouTubePlayerResponse
} from "./youtubePlayer";
import type {
  DebugLogFields,
  ExtensionRequest,
  ExtensionResponse,
  SubtitleTranslationChunkResultMessage,
  SubtitleTranslationProgressMessage,
  SubtitleTrackTranslationRequest,
  SubtitleTranslationCacheRequest,
  SubtitleTranslationCacheResponse,
  SubtitleTranslationResultResponse
} from "../shared/messages";
import type { ProviderSelection } from "../shared/providers";
import {
  createTranslationModelResolver,
  DEFAULT_TARGET_LANG,
  getBrowserDefaultTargetLang,
  normalizeCacheEnabled,
  normalizeDebugLogging,
  normalizeEnabled,
  normalizeProvider,
  normalizeTargetLang,
  normalizeYouTubeSubtitleTimeoutMs,
  type StoredOptions
} from "../shared/options";
import {
  createSubtitleSourceTimelineHash,
  createSubtitleTrackIdentity,
  planSubtitleChunks,
  SUBTITLE_TRANSLATION_PROMPT_VERSION,
  type TranslatedSubtitleCue,
  type YouTubeCaptionTrack,
  type YouTubeSubtitleCue
} from "../shared/youtubeSubtitles";
import {
  extractCaptionTracksFromPlayerResponse,
  isCaptionLanguageTarget,
  isCaptionTrackLanguageTarget,
  selectCaptionTrackCandidates
} from "./youtubeCaptionTracks";
import { YouTubeSubtitleOverlay } from "./youtubeSubtitleOverlay";
import { YouTubeSubtitlePrompt } from "./youtubeSubtitlePrompt";
import { loadSubtitleCues, type TranscriptSources } from "./youtubeSubtitleSource";

type SessionDeps = TranscriptSources & { getPlayerResponse?: () => unknown };

const resolveTranslationModel = createTranslationModelResolver(async (provider) => {
  const response = await chrome.runtime.sendMessage<ExtensionRequest, ExtensionResponse>({
    type: "GET_PROVIDER_MODELS",
    requestId: createRequestId(),
    provider
  });
  if (response?.type !== "PROVIDER_MODELS_RESULT") {
    throw new Error("Missing model catalog");
  }
  return (response.ok ? response.catalog : response.fallbackCatalog).defaultModel || "default";
});

type CurrentSubtitleSource = Omit<PendingSubtitleSource, "trackCandidates"> & {
  cues: YouTubeSubtitleCue[];
  sourceTimelineHash: string;
  sourceTrackIdentity: string;
};

type PendingSubtitleSource = {
  videoId: string;
  trackCandidates: YouTubeCaptionTrack[];
  targetLang: string;
  provider: ProviderSelection;
  model: string;
  timeoutMs: number;
  cacheEnabled: boolean;
  debugLogging: boolean;
};

export class YouTubeSubtitleSession {
  private readonly declinedVideoIds = new Set<string>();
  private readonly prompt = new YouTubeSubtitlePrompt({
    onAccept: () => void this.acceptTranslation(),
    onDecline: () => this.declineTranslation()
  });
  private readonly overlay = new YouTubeSubtitleOverlay();
  private current: CurrentSubtitleSource | null = null;
  private pending: PendingSubtitleSource | null = null;
  private translatedCues: TranslatedSubtitleCue[] | null = null;
  private video: HTMLVideoElement | null = null;
  private nativeSubtitleButton: HTMLButtonElement | null = null;
  private debugLogWriteQueue: Promise<void> = Promise.resolve();
  private refreshSequence = 0;
  private videoId: string | null = null;
  private preparedSource: PendingSubtitleSource | null = null;
  private refreshing: Promise<void> | null = null;
  private sourceController = new AbortController();
  private stopped = false;
  private activeTranslationRequestId: string | null = null;
  private playbackPending = false;
  private subtitleTranslationErrorMessage: string | null = null;
  private lastOverlayDebugSignature: string | null = null;
  private readonly handleVideoTimeUpdate = () => {
    if (this.isCurrentVideo() && this.video) {
      this.overlay.update(this.video.currentTime);
    }
  };
  private readonly handleNativeSubtitleButtonClick = () => {
    void Promise.resolve().then(() => this.syncNativeSubtitleButtonState());
  };
  private readonly handleRuntimeMessage = (message: ExtensionRequest) => {
    if (message.type === "SUBTITLE_TRANSLATION_PROGRESS") {
      this.handleTranslationProgress(message);
      return;
    }

    if (message.type === "SUBTITLE_TRANSLATION_CHUNK_RESULT") {
      this.handleTranslationChunkResult(message);
    }
  };

  constructor(private readonly deps: SessionDeps = {}) {
    chrome.runtime.onMessage.addListener(this.handleRuntimeMessage);
  }

  private get translationInFlight(): boolean {
    return this.activeTranslationRequestId !== null;
  }

  private isCurrentVideo(): boolean {
    return !this.stopped && this.videoId !== null &&
      this.videoId === getCurrentYouTubeVideoId() &&
      this.video === document.querySelector("video");
  }

  private isActive(requestId: string): boolean {
    return this.activeTranslationRequestId === requestId && this.isCurrentVideo();
  }

  reset(notifyBackground = true): void {
    ++this.refreshSequence;
    this.sourceController.abort();
    this.sourceController = new AbortController();
    this.refreshing = null;
    const requestId = this.activeTranslationRequestId;
    this.activeTranslationRequestId = null;
    if (requestId && notifyBackground) {
      void chrome.runtime.sendMessage<ExtensionRequest, ExtensionResponse>({
        type: "CANCEL_SUBTITLE_TRANSLATION", requestId
      }).catch(() => undefined);
    }
    this.current = null;
    this.pending = null;
    this.preparedSource = null;
    this.translatedCues = null;
    this.subtitleTranslationErrorMessage = null;
    this.lastOverlayDebugSignature = null;
    this.playbackPending = false;
    this.overlay.clear();
    this.prompt.setState({ status: "hidden" });
    this.bindNativeSubtitleButton(null);
    this.bindVideo(null);
    this.videoId = null;
  }

  async refresh(): Promise<void> {
    if (this.stopped) return;
    const videoId = getCurrentYouTubeVideoId();
    const video = document.querySelector("video");
    if (this.videoId !== videoId || (this.video && this.video !== video)) {
      this.reset();
    }
    if (!videoId || !(video instanceof HTMLVideoElement)) return;
    this.videoId = videoId;
    if (this.refreshing) return this.refreshing;
    const task = this.refreshSource(videoId, video, ++this.refreshSequence);
    this.refreshing = task;
    try {
      await task;
    } finally {
      if (this.refreshing === task) this.refreshing = null;
    }
  }

  private async refreshSource(videoId: string, video: HTMLVideoElement, sequence: number): Promise<void> {
    try {
      const options = (await chrome.storage.local.get("hoverTransPort")) as StoredOptions;
      if (sequence !== this.refreshSequence || videoId !== getCurrentYouTubeVideoId()) return;
      const storedOptions = options.hoverTransPort;
      if (!normalizeEnabled(storedOptions?.enabled)) {
        this.reset();
        return;
      }

      const playerRoot = document.querySelector(".html5-video-player") ?? document.body;
      this.prompt.mount(playerRoot);
      this.overlay.mount(playerRoot);
      this.bindVideo(video);
      this.bindNativeSubtitleButton(getNativeSubtitleButton());
      if (this.translationInFlight) return;

      const provider = normalizeProvider(storedOptions?.provider);
      const targetLang = normalizeTargetLang(
        storedOptions?.targetLang,
        getBrowserDefaultTargetLang()
      );
      const cacheEnabled = normalizeCacheEnabled(storedOptions?.cacheEnabled);
      const timeoutMs = normalizeYouTubeSubtitleTimeoutMs(
        storedOptions?.youtubeSubtitleTimeoutMs
      );
      const debugLogging = normalizeDebugLogging(storedOptions?.debugLogging);

      const tracks = extractCaptionTracksFromPlayerResponse(
        this.deps.getPlayerResponse?.() ?? readYouTubePlayerResponse()
      );
      // During SPA navigation the old player response can outlive its URL.
      const currentTracks = tracks.filter((track) => {
        const id = new URL(track.baseUrl).searchParams.get("v");
        return !id || id === videoId;
      });
      const activeTrack = readActiveCaptionTrack(video);
      const activeTrackIsTarget = Boolean(
        activeTrack &&
          isCaptionLanguageTarget(activeTrack.languageCode, targetLang)
      );
      const targetTrackAvailable = currentTracks.some((track) =>
        isCaptionTrackLanguageTarget(track, targetLang)
      );

      if (activeTrackIsTarget || targetTrackAvailable) {
        this.preparedSource = null;
        this.current = null;
        this.pending = null;
        this.translatedCues = null;
        this.subtitleTranslationErrorMessage = null;
        this.lastOverlayDebugSignature = null;
        this.overlay.clear();
        this.prompt.setState({ status: "hidden" });
        return;
      }

      const trackCandidates = selectCaptionTrackCandidates({
        tracks: currentTracks,
        activeLanguageCode: activeTrack?.languageCode,
        activeKind: activeTrack?.kind,
        targetLang
      });

      if (trackCandidates.length === 0) {
        this.preparedSource = null;
        this.current = null;
        this.pending = null;
        this.translatedCues = null;
        this.lastOverlayDebugSignature = null;
        this.overlay.clear();
        this.prompt.setState(
          this.isNativeSubtitleButtonOn()
            ? {
                status: "error",
                message: "사용 가능한 YouTube 자막이 없습니다."
              }
            : { status: "hidden" }
        );
        return;
      }

      const model = await resolveTranslationModel(storedOptions, provider);
      if (sequence !== this.refreshSequence || !this.isCurrentVideo() || this.translationInFlight) {
        return;
      }
      const pendingSource: PendingSubtitleSource = {
        videoId,
        trackCandidates,
        targetLang,
        provider,
        model,
        timeoutMs,
        cacheEnabled,
        debugLogging
      };
      if (isSamePendingSubtitleSource(this.preparedSource, pendingSource)) {
        this.syncNativeSubtitleButtonState();
        return;
      }

      this.current = null;
      this.pending = null;
      this.preparedSource = null;
      this.translatedCues = null;
      this.subtitleTranslationErrorMessage = null;
      this.lastOverlayDebugSignature = null;
      this.overlay.clear();
      this.prompt.setState({ status: "hidden" });
      const loadedSource = await this.loadCurrentSubtitleSource(pendingSource, false);

      if (sequence !== this.refreshSequence) {
        return;
      }

      if (!this.isCurrentVideo()) return;
      this.preparedSource = pendingSource;
      if (!loadedSource) {
        this.pending = pendingSource;
        this.syncNativeSubtitleButtonState();
        return;
      }

      this.current = loadedSource;
      this.pending = null;

      if (cacheEnabled) {
        const cacheResponse = await this.lookupCache(this.current);

        if (sequence !== this.refreshSequence || !this.isCurrentVideo() || this.translationInFlight) {
          return;
        }

        if (cacheResponse.ok && cacheResponse.cached) {
          this.subtitleTranslationErrorMessage = null;
          this.translatedCues = cacheResponse.cues;

          if (this.isNativeSubtitleButtonOn()) {
            this.activate(cacheResponse.cues);
          } else {
            this.overlay.clear();
            this.prompt.setState({ status: "hidden" });
          }
          return;
        }
      }

      this.syncNativeSubtitleButtonState();
    } catch (error) {
      if (isExtensionContextInvalidated(error)) {
        this.stop(false);
        return;
      }

      if (sequence === this.refreshSequence && this.isCurrentVideo() && !this.translationInFlight) {
        this.current = null;
        this.preparedSource = null;
        this.prompt.setState(
          this.isNativeSubtitleButtonOn()
            ? {
                status: "error",
                message: "YouTube 자막을 불러오지 못했습니다."
              }
            : { status: "hidden" }
        );
      }
    }
  }

  async acceptTranslation(): Promise<void> {
    if (!this.isCurrentVideo() || this.translationInFlight || (!this.current && !this.pending)) return;

    const requestId = createRequestId();
    this.activeTranslationRequestId = requestId;
    try {
      const options = (await chrome.storage.local.get("hoverTransPort")) as StoredOptions;
      if (!this.isActive(requestId)) return;
      if (!normalizeEnabled(options.hoverTransPort?.enabled)) {
        this.reset();
        return;
      }
      await this.runAcceptTranslation(requestId);
    } catch (error) {
      if (isExtensionContextInvalidated(error)) {
        this.stop(false);
      } else if (this.isActive(requestId)) {
        this.showSubtitleTranslationError("자막 번역 요청을 처리하지 못했습니다.");
        await this.resumeOnce(requestId);
      }
    } finally {
      if (this.activeTranslationRequestId === requestId) {
        this.activeTranslationRequestId = null;
        this.playbackPending = false;
        if (!this.isNativeSubtitleButtonOn()) this.syncNativeSubtitleButtonState();
      }
    }
  }

  private async resumeOnce(requestId: string): Promise<void> {
    if (!this.isActive(requestId) || !this.playbackPending) return;
    this.playbackPending = false;
    await this.video?.play().catch(() => undefined);
  }

  private async runAcceptTranslation(requestId: string): Promise<void> {
    const video = this.video;
    if (!video) return;
    const wasPlaying = !video.paused;
    this.playbackPending = true;
    video.pause();
    const resumePlaybackIfNeeded = async (): Promise<void> => {
      if (wasPlaying) await this.resumeOnce(requestId);
    };
    this.subtitleTranslationErrorMessage = null;
    this.writeDebugEvent("youtube.subtitle.accept", {
      hasCurrent: this.current !== null,
      hasPending: this.pending !== null,
      videoId: this.current?.videoId ?? this.pending?.videoId ?? null
    });

    if (!this.current) {
      if (!this.pending) {
        this.writeDebugEvent("youtube.subtitle.accept_no_source");
        this.prompt.setState({
          status: "error",
          message: "YouTube 자막 스크립트를 읽지 못했습니다."
        });
        await resumePlaybackIfNeeded();
        return;
      }

      this.prompt.setState({
        status: "loading",
        message: "자막 스크립트 읽는 중..."
      });

      try {
        const loaded = await this.loadCurrentSubtitleSource(this.pending, true);
        if (!this.isActive(requestId)) return;
        this.current = loaded;
      } catch (error) {
        if (!this.isActive(requestId)) return;
        if (isExtensionContextInvalidated(error)) {
          this.stop(false);
          return;
        }

        this.writeDebugEvent("youtube.subtitle.panel_dom_error", {
          message: formatDebugError(error)
        });
        this.current = null;
      }

      if (!this.current) {
        this.writeDebugEvent("youtube.subtitle.panel_dom_empty", {
          videoId: this.pending.videoId,
          trackCandidateCount: this.pending.trackCandidates.length
        });
        this.prompt.setState({
          status: "error",
          message: "YouTube 자막 스크립트를 읽지 못했습니다."
        });
        await resumePlaybackIfNeeded();
        return;
      }

      this.pending = null;
      this.writeDebugEvent("youtube.subtitle.source_loaded", {
        videoId: this.current.videoId,
        cueCount: this.current.cues.length,
        sourceTimelineHash: this.current.sourceTimelineHash,
        sourceTrackIdentity: this.current.sourceTrackIdentity,
        targetLang: this.current.targetLang,
        provider: this.current.provider,
        model: this.current.model,
        cacheEnabled: this.current.cacheEnabled
      });

      if (this.current.cacheEnabled) {
        this.writeDebugEvent("youtube.subtitle.cache_lookup_start", {
          videoId: this.current.videoId,
          sourceTimelineHash: this.current.sourceTimelineHash
        });
        let cacheResponse: SubtitleTranslationCacheResponse | null = null;

        try {
          cacheResponse = await this.lookupCache(this.current);
        } catch (error) {
          this.writeDebugEvent("youtube.subtitle.cache_lookup_result", {
            ok: false,
            cached: false,
            message: formatDebugError(error)
          });
        }

        if (!this.isActive(requestId)) return;
        if (cacheResponse) {
          this.writeDebugEvent("youtube.subtitle.cache_lookup_result", {
            ok: cacheResponse.ok,
            cached: cacheResponse.ok ? cacheResponse.cached : false,
            error: cacheResponse.ok ? null : cacheResponse.error,
            message: cacheResponse.ok ? null : cacheResponse.message
          });
        }

        if (cacheResponse?.ok && cacheResponse.cached) {
          this.activate(cacheResponse.cues);

          await this.resumeOnce(requestId);
          return;
        }
      }
    }

    const chunkCountEstimate = planSubtitleChunks(this.current.cues).length;
    this.prompt.setState({
      status: "loading",
      message: `번역 중... 0/${chunkCountEstimate}`
    });
    this.writeDebugEvent("youtube.subtitle.translation_start", {
      videoId: this.current.videoId,
      cueCount: this.current.cues.length,
      chunkCountEstimate,
      targetLang: this.current.targetLang,
      provider: this.current.provider,
      model: this.current.model,
      promptVersion: SUBTITLE_TRANSLATION_PROMPT_VERSION,
      timeoutMs: this.current.timeoutMs,
      cacheEnabled: this.current.cacheEnabled
    });

    const currentTimeMs = Math.round(video.currentTime * 1000);
    let response: SubtitleTranslationResultResponse;

    try {
      response = await chrome.runtime.sendMessage<
        SubtitleTrackTranslationRequest,
        SubtitleTranslationResultResponse
      >({
        type: "TRANSLATE_SUBTITLE_TRACK",
        requestId,
        videoId: this.current.videoId,
        sourceTrackIdentity: this.current.sourceTrackIdentity,
        sourceTimelineHash: this.current.sourceTimelineHash,
        targetLang: this.current.targetLang,
        provider: this.current.provider,
        model: this.current.model,
        promptVersion: SUBTITLE_TRANSLATION_PROMPT_VERSION,
        cues: this.current.cues,
        currentTimeMs,
        timeoutMs: this.current.timeoutMs,
        cacheEnabled: this.current.cacheEnabled,
        debugLogging: this.current.debugLogging
      });
    } catch (error) {
      if (!this.isActive(requestId)) return;
      if (isExtensionContextInvalidated(error)) {
        this.stop(false);
        return;
      }

      this.writeDebugEvent("youtube.subtitle.translation_error", {
        message: formatDebugError(error)
      });
      this.showSubtitleTranslationError("자막 번역에 실패했습니다.");
      await resumePlaybackIfNeeded();
      return;
    }

    if (!this.isActive(requestId)) return;
    if (!response || response.requestId !== requestId) {
      this.showSubtitleTranslationError("자막 번역 결과를 받지 못했습니다.");
      await resumePlaybackIfNeeded();
      return;
    }
    this.writeDebugEvent("youtube.subtitle.translation_result", {
      ok: response.ok,
      cached: response.ok ? response.cached : false,
      partial: response.ok ? response.partial ?? false : false,
      failedChunkCount: response.ok ? response.failedChunkCount ?? 0 : 0,
      provider: response.ok ? response.provider : response.provider ?? null,
      translatedCueCount: response.ok ? response.cues.length : 0,
      error: response.ok ? null : response.error,
      message: response.message ?? null,
      elapsedMs: response.ok ? response.elapsedMs : response.elapsedMs ?? null
    });
    if (response.type === "SUBTITLE_TRANSLATION_RESULT" && response.ok) {
      this.subtitleTranslationErrorMessage = null;
      this.activate(response.cues);

      if (response.partial && response.message) {
        this.subtitleTranslationErrorMessage = response.message;
        this.prompt.setState({
          status: "error",
          message: response.message
        });
      }

      await this.resumeOnce(requestId);
      return;
    }

    if (this.translatedCues && this.translatedCues.length > 0) {
      this.subtitleTranslationErrorMessage =
        response.type === "SUBTITLE_TRANSLATION_RESULT" && !response.ok
          ? response.message
          : "일부 자막 번역에 실패했습니다.";
      this.prompt.setState({
        status: "error",
        message: this.subtitleTranslationErrorMessage
      });

      await this.resumeOnce(requestId);
      return;
    }

    this.showSubtitleTranslationError(
      response.type === "SUBTITLE_TRANSLATION_RESULT" && !response.ok
        ? response.message
        : "자막 번역에 실패했습니다."
    );
    await resumePlaybackIfNeeded();
  }

  private async loadCurrentSubtitleSource(
    pendingSource: PendingSubtitleSource,
    accepted: boolean
  ): Promise<CurrentSubtitleSource | null> {
    const loaded = await loadSubtitleCues(
      pendingSource.videoId,
      pendingSource.trackCandidates,
      accepted,
      this.deps,
      this.sourceController.signal,
      (event, fields) => this.writeDebugEvent(event, fields)
    );

    if (!loaded) {
      return null;
    }

    return {
      videoId: pendingSource.videoId,
      cues: loaded.cues,
      sourceTimelineHash: createSubtitleSourceTimelineHash(loaded.cues),
      sourceTrackIdentity: createSubtitleTrackIdentity(loaded.track),
      targetLang: pendingSource.targetLang,
      provider: pendingSource.provider,
      model: pendingSource.model,
      timeoutMs: pendingSource.timeoutMs,
      cacheEnabled: pendingSource.cacheEnabled,
      debugLogging: pendingSource.debugLogging
    };
  }

  private writeDebugEvent(event: string, fields: DebugLogFields = {}): void {
    const debugLogging = this.current?.debugLogging ?? this.pending?.debugLogging;

    if (!debugLogging) {
      return;
    }

    const requestId = createRequestId();

    this.debugLogWriteQueue = this.debugLogWriteQueue
      .then(() =>
        chrome.runtime.sendMessage<ExtensionRequest, ExtensionResponse>({
          type: "WRITE_DEBUG_LOG_EVENT",
          requestId,
          event,
          fields
        })
      )
      .then(() => undefined)
      .catch(() => undefined);
  }

  private async lookupCache(
    current: CurrentSubtitleSource
  ): Promise<SubtitleTranslationCacheResponse> {
    const requestId = createRequestId();

    return chrome.runtime.sendMessage<
      SubtitleTranslationCacheRequest,
      SubtitleTranslationCacheResponse
    >({
      type: "GET_SUBTITLE_TRANSLATION_CACHE",
      requestId,
      videoId: current.videoId,
      sourceTrackIdentity: current.sourceTrackIdentity,
      sourceTimelineHash: current.sourceTimelineHash,
      targetLang: current.targetLang,
      provider: current.provider,
      model: current.model,
      promptVersion: SUBTITLE_TRANSLATION_PROMPT_VERSION
    });
  }

  private activate(
    cues: TranslatedSubtitleCue[],
    options: { hidePrompt?: boolean } = {}
  ): void {
    if (this.stopped) {
      return;
    }

    this.translatedCues = cues;
    this.overlay.setCues(cues);
    if (options.hidePrompt ?? true) {
      this.prompt.setState({ status: "hidden" });
    }
    this.handleVideoTimeUpdate();
    const activeCueId = this.video
      ? findActiveTranslatedCue(cues, this.video.currentTime)?.id ?? null
      : null;
    const debugState = this.overlay.getDebugState();
    const debugSignature = JSON.stringify({
      cueCount: cues.length,
      activeCueId,
      captionContainerActive: debugState.captionContainerActive,
      overlayNodeHidden: debugState.overlayNodeHidden,
      overlayTextLength: debugState.overlayTextLength
    });

    if (debugSignature === this.lastOverlayDebugSignature) {
      return;
    }

    this.lastOverlayDebugSignature = debugSignature;
    this.writeDebugEvent("youtube.subtitle.overlay_activated", {
      cueCount: cues.length,
      currentTimeMs: this.video
        ? Math.round(this.video.currentTime * 1000)
        : null,
      activeCueId,
      ...debugState
    });
  }

  private applyTranslatedCueChunk(cues: TranslatedSubtitleCue[]): void {
    if (this.stopped || cues.length === 0) {
      return;
    }

    this.translatedCues = mergeTranslatedSubtitleCues(
      this.translatedCues ?? [],
      cues
    );
    if (!this.isNativeSubtitleButtonOn()) return;
    this.overlay.setCues(this.translatedCues);
    this.handleVideoTimeUpdate();
  }

  private showSubtitleTranslationError(message: string): void {
    this.subtitleTranslationErrorMessage = message;
    this.translatedCues = null;
    this.lastOverlayDebugSignature = null;
    this.overlay.clear();
    this.prompt.setState({
      status: "error",
      message
    });
  }

  private handleTranslationProgress(
    message: Pick<
      SubtitleTranslationProgressMessage,
      "requestId" | "currentChunk" | "totalChunks"
    >
  ): void {
    if (!this.isActive(message.requestId)) {
      return;
    }

    if (!this.isNativeSubtitleButtonOn()) return;
    const currentChunk = Math.max(1, Math.round(message.currentChunk));
    const totalChunks = Math.max(currentChunk, Math.round(message.totalChunks));
    this.prompt.setState({
      status: "loading",
      message: `번역 중... ${currentChunk}/${totalChunks}`
    });
  }

  private handleTranslationChunkResult(
    message: SubtitleTranslationChunkResultMessage
  ): void {
    if (!this.isActive(message.requestId)) {
      return;
    }

    this.applyTranslatedCueChunk(message.cues);
    this.handleTranslationProgress(message);
    const shouldResumePlayback = this.playbackPending;
    this.writeDebugEvent("youtube.subtitle.chunk_result", {
      currentChunk: message.currentChunk,
      totalChunks: message.totalChunks,
      cueCount: message.cues.length,
      provider: message.provider,
      cached: message.cached,
      elapsedMs: message.elapsedMs,
      shouldResumePlayback,
      videoPausedBeforeResume: this.video?.paused ?? null
    });

    void this.resumeOnce(message.requestId);
  }

  private declineTranslation(): void {
    if (this.current) {
      this.declinedVideoIds.add(this.current.videoId);
    } else if (this.pending) {
      this.declinedVideoIds.add(this.pending.videoId);
    }

    this.prompt.setState({ status: "hidden" });
  }

  private bindVideo(video: HTMLVideoElement | null): void {
    if (this.video === video) {
      return;
    }

    if (this.video) {
      this.video.removeEventListener("timeupdate", this.handleVideoTimeUpdate);
      this.video.removeEventListener("seeked", this.handleVideoTimeUpdate);
    }

    this.video = video;
    if (!this.video) return;
    this.video.addEventListener("timeupdate", this.handleVideoTimeUpdate);
    this.video.addEventListener("seeked", this.handleVideoTimeUpdate);
  }

  private bindNativeSubtitleButton(button: HTMLButtonElement | null): void {
    if (this.nativeSubtitleButton === button) {
      return;
    }

    this.nativeSubtitleButton?.removeEventListener(
      "click",
      this.handleNativeSubtitleButtonClick
    );
    this.nativeSubtitleButton = button;
    this.nativeSubtitleButton?.addEventListener(
      "click",
      this.handleNativeSubtitleButtonClick
    );
  }

  private syncNativeSubtitleButtonState(): void {
    if (!this.isCurrentVideo()) return;
    if (this.translationInFlight) {
      if (!this.isNativeSubtitleButtonOn()) {
        this.overlay.clear();
        this.prompt.setState({ status: "hidden" });
      } else if (this.translatedCues) {
        this.activate(this.translatedCues, { hidePrompt: false });
      }
      return;
    }

    if (!this.isNativeSubtitleButtonOn()) {
      const hadTranslationError = Boolean(this.subtitleTranslationErrorMessage);
      this.subtitleTranslationErrorMessage = null;
      this.lastOverlayDebugSignature = null;
      this.overlay.clear();
      if (hadTranslationError) {
        this.translatedCues = null;
      }
      this.prompt.setState({ status: "hidden" });
      return;
    }

    if (this.subtitleTranslationErrorMessage) {
      if (this.translatedCues) {
        this.activate(this.translatedCues, { hidePrompt: false });
      }
      this.prompt.setState({
        status: "error",
        message: this.subtitleTranslationErrorMessage
      });
      return;
    }

    if (this.translatedCues) {
      this.activate(this.translatedCues);
      return;
    }

    const videoId = this.current?.videoId ?? this.pending?.videoId;
    const targetLang =
      this.current?.targetLang ?? this.pending?.targetLang ?? DEFAULT_TARGET_LANG;

    this.prompt.setState(
      videoId && !this.declinedVideoIds.has(videoId)
        ? { status: "prompt", targetLang }
        : { status: "hidden" }
    );
  }

  private isNativeSubtitleButtonOn(): boolean {
    return this.nativeSubtitleButton?.getAttribute("aria-pressed") === "true";
  }

  stop(notifyBackground = true): void {
    this.reset(notifyBackground);
    this.stopped = true;
    this.prompt.destroy();
    chrome.runtime.onMessage.removeListener?.(this.handleRuntimeMessage);
  }
}

export function startYouTubeSubtitleSession(): (() => void) | undefined {
  if (!isYouTubeHost()) return undefined;

  const session = new YouTubeSubtitleSession();
  let refreshTimer: number | undefined;
  const observer = new MutationObserver(scheduleRefresh);

  function runSessionRefresh(): void {
    refreshTimer = undefined;
    void session.refresh().catch((error) => {
      if (isExtensionContextInvalidated(error)) {
        dispose();
        return;
      }
      console.error("Hover Trans Port YouTube subtitle refresh failed.", error);
    });
  }

  function scheduleRefresh(): void {
    if (refreshTimer !== undefined) window.clearTimeout(refreshTimer);
    refreshTimer = window.setTimeout(runSessionRefresh, 120);
  }

  function stopObserving(): void {
    observer.disconnect();
    if (refreshTimer !== undefined) window.clearTimeout(refreshTimer);
    refreshTimer = undefined;
  }

  function suspend(): void {
    stopObserving();
    session.reset();
  }

  function resume(): void {
    if (document.body) observer.observe(document.body, { childList: true, subtree: true });
    scheduleRefresh();
  }

  function dispose(): void {
    stopObserving();
    session.stop();
    window.removeEventListener("yt-navigate-start", suspend);
    window.removeEventListener("yt-navigate-finish", resume);
    window.removeEventListener("pagehide", suspend);
    window.removeEventListener("pageshow", resume);
  }

  window.addEventListener("yt-navigate-start", suspend);
  window.addEventListener("yt-navigate-finish", resume);
  window.addEventListener("pagehide", suspend);
  window.addEventListener("pageshow", resume);
  resume();
  return dispose;
}

function formatDebugError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function isSamePendingSubtitleSource(
  left: PendingSubtitleSource | null,
  right: PendingSubtitleSource
): boolean {
  return Boolean(
    left &&
      left.videoId === right.videoId &&
      left.targetLang === right.targetLang &&
      left.provider === right.provider &&
      left.model === right.model &&
      left.timeoutMs === right.timeoutMs &&
      left.cacheEnabled === right.cacheEnabled &&
      left.debugLogging === right.debugLogging &&
      createTrackCandidatesIdentity(left.trackCandidates) ===
        createTrackCandidatesIdentity(right.trackCandidates)
  );
}

function createTrackCandidatesIdentity(tracks: YouTubeCaptionTrack[]): string {
  return tracks.map((track) => createSubtitleTrackIdentity(track)).join("\n");
}

function findActiveTranslatedCue(
  cues: TranslatedSubtitleCue[],
  currentTimeSeconds: number
): TranslatedSubtitleCue | null {
  const currentMs = Math.round(currentTimeSeconds * 1000);

  return (
    cues.find((cue) => currentMs >= cue.startMs && currentMs < cue.endMs) ?? null
  );
}

function mergeTranslatedSubtitleCues(
  existing: TranslatedSubtitleCue[],
  incoming: TranslatedSubtitleCue[]
): TranslatedSubtitleCue[] {
  const cuesById = new Map<string, TranslatedSubtitleCue>();

  for (const cue of existing) {
    cuesById.set(cue.id, cue);
  }

  for (const cue of incoming) {
    cuesById.set(cue.id, cue);
  }

  return [...cuesById.values()].sort((left, right) => {
    if (left.startMs !== right.startMs) {
      return left.startMs - right.startMs;
    }

    return left.endMs - right.endMs;
  });
}

function isExtensionContextInvalidated(error: unknown): boolean {
  const message =
    typeof error === "object" && error && "message" in error
      ? String((error as { message?: unknown }).message ?? "")
      : String(error);

  return message.toLowerCase().includes("extension context invalidated");
}
