import type { DebugLogFields } from "../shared/messages";
import {
  createSubtitleTrackIdentity,
  type YouTubeCaptionTrack,
  type YouTubeSubtitleCue
} from "../shared/youtubeSubtitles";
import {
  fetchYouTubeTranscript,
  fetchYouTubeTranscriptFromTranscriptPanel,
  fetchYouTubeTranscriptPanel
} from "./youtubeTranscriptFetch";

export type TranscriptSources = {
  fetchTranscript?: typeof fetchYouTubeTranscript;
  fetchTranscriptPanel?: typeof fetchYouTubeTranscriptPanel;
  fetchTranscriptFromPanelDom?: typeof fetchYouTubeTranscriptFromTranscriptPanel;
};

function createTranscriptPanelTrack(
  videoId: string,
  fallbackTrack: YouTubeCaptionTrack | undefined
): YouTubeCaptionTrack {
  return {
    id: `transcript-panel:${videoId}`,
    languageCode: fallbackTrack?.languageCode ?? "unknown",
    displayName: "YouTube transcript",
    kind: fallbackTrack?.kind ?? "manual",
    baseUrl: `youtubei:get_transcript:${videoId}`
  };
}

// Background prefetch only reads timed text. Opening a transcript panel
// and using its API fallback require an explicit translation request.
export async function loadSubtitleCues(
  videoId: string,
  tracks: YouTubeCaptionTrack[],
  accepted: boolean,
  sources: TranscriptSources,
  signal: AbortSignal,
  debug: (event: string, fields: DebugLogFields) => void
): Promise<{ track: YouTubeCaptionTrack; cues: YouTubeSubtitleCue[] } | null> {
  signal.throwIfAborted();
  const panelTrack = createTranscriptPanelTrack(videoId, tracks[0]);
  if (accepted) {
    const fromPanel = sources.fetchTranscriptFromPanelDom ?? fetchYouTubeTranscriptFromTranscriptPanel;
    const cues = await fromPanel({
      signal,
      onDebug: (event, fields) => {
        if (!signal.aborted) debug(event, { ...fields, videoId });
      }
    });
    signal.throwIfAborted();
    if (cues.length > 0) return { track: panelTrack, cues };
  }

  const fetchTrack = sources.fetchTranscript ?? fetchYouTubeTranscript;
  let lastError: unknown;
  let sawEmptyTranscript = false;
  for (const [trackIndex, track] of tracks.entries()) {
    const fields = {
      videoId,
      trackIndex,
      trackCandidateCount: tracks.length,
      trackIdentity: createSubtitleTrackIdentity(track),
      languageCode: track.languageCode,
      kind: track.kind
    };
    try {
      const cues = await fetchTrack(track, signal);
      signal.throwIfAborted();
      debug("youtube.subtitle.timedtext_fetch_result", { ...fields, cueCount: cues.length, error: null });
      if (cues.length > 0) return { track, cues };
      sawEmptyTranscript = true;
    } catch (error) {
      signal.throwIfAborted();
      lastError = error;
      debug("youtube.subtitle.timedtext_fetch_result", {
        ...fields, cueCount: 0, error: error instanceof Error ? error.message : String(error)
      });
    }
  }

  if (accepted) {
    try {
      const cues = await (sources.fetchTranscriptPanel ?? fetchYouTubeTranscriptPanel)(signal);
      signal.throwIfAborted();
      debug("youtube.subtitle.panel_api_result", { videoId, cueCount: cues.length, error: null });
      if (cues.length > 0) return { track: panelTrack, cues };
    } catch (error) {
      signal.throwIfAborted();
      debug("youtube.subtitle.panel_api_result", {
        videoId, cueCount: 0, error: error instanceof Error ? error.message : String(error)
      });
    }
  }
  if (!sawEmptyTranscript && lastError) throw lastError;
  return null;
}
