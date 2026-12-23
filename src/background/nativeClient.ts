import {
  type NativeCacheClearResponse,
  type NativeDebugLogFields,
  type NativeHostInfoResponse,
  type NativeProviderModelsResponse,
  type NativeProviderStatusRequest,
  type NativeProviderStatusResponse,
  type NativeRequest,
  type NativeResponse,
  type NativeSubtitleCacheWriteResponse,
  type NativeSubtitleCacheResponse,
  type NativeSubtitleTranslateResponse,
  type NativeTranslateResultResponse
} from "../shared/nativeProtocol";
import type {
  SubtitleTrackTranslationRequest,
  SubtitleTranslationCacheRequest,
  SubtitleTranslationCacheResponse,
  SubtitleTranslationResultResponse,
  TranslationTarget
} from "../shared/messages";
import { evaluateNativeHostCompatibility } from "../shared/nativeHostCompatibility";
import { sendNativeHostMessage, sendStatusCheckMessageWithRetry } from "./nativeTransport";
import type {
  ProviderId,
  ProviderModelCatalog,
  ProviderSelection
} from "../shared/providers";
import {
  formatProviderUnavailableMessage,
  getFallbackModelCatalog,
  getProviderLabel,
  resolveProviderForModel
} from "../shared/providers";
import {
  DEFAULT_CACHE_ENABLED,
  DEFAULT_DEBUG_LOGGING,
  DEFAULT_TIMEOUT_MS,
  getBrowserDefaultTargetLang,
  createTranslationModelResolver,
  normalizeCacheEnabled,
  normalizeEnabled,
  normalizeDebugLogging,
  normalizeProvider,
  normalizeTargetLang,
  normalizeTimeoutMs,
  normalizeYouTubeSubtitleTimeoutMs,
  type StoredOptions
} from "../shared/options";
import {
  createTranslationInflightKey,
  TranslationInflightRegistry
} from "./translationInflight";
import type {
  TranslatedSubtitleCue,
  SubtitleChunk,
  YouTubeSubtitleCue
} from "../shared/youtubeSubtitles";
import {
  orderSubtitleChunksForPlayback,
  planSubtitleChunks
} from "../shared/youtubeSubtitles";

const NATIVE_TRANSLATION_OVERHEAD_MS = 5000;
const SUBTITLE_CHUNK_MAX_ATTEMPTS = 1;
const SUBTITLE_NATIVE_RESPONSE_TIMEOUT_MULTIPLIER = 2;
const SUBTITLE_NATIVE_RESPONSE_TIMEOUT_OVERHEAD_MS = 10_000;
const SUBTITLE_CACHE_WRITE_TIMEOUT_MS = 3000;
const translationInflightRequests =
  new TranslationInflightRegistry<NativeTranslationStatus>();

const canceled = {
  ok: false,
  error: "TRANSLATION_CANCELED",
  message: "번역 요청이 취소되었습니다.",
  retryable: false
} as const;

async function translationAllowed(): Promise<boolean> {
  const stored = (await chrome.storage.local.get("hoverTransPort")) as StoredOptions;
  return normalizeEnabled(stored.hoverTransPort?.enabled);
}

type ExtensionTranslationError =
  | "TRANSLATION_CANCELED"
  | "NO_TRANSLATION_TARGET"
  | "NATIVE_HOST_UNAVAILABLE"
  | "NATIVE_HOST_UPDATE_REQUIRED"
  | "NATIVE_HOST_UNSUPPORTED"
  | "PROVIDER_NOT_FOUND"
  | "PROVIDER_UNAVAILABLE"
  | "PROVIDER_TIMEOUT"
  | "PROVIDER_EXIT_NONZERO"
  | "PROVIDER_OUTPUT_PARSE_FAILED"
  | "CACHE_ERROR"
  | "UNKNOWN_ERROR";

export type NativeHostStatus =
  | {
      ok: true;
      status: "ready";
      hostVersion: string;
      bridgeVersion: string;
      protocolVersion: number;
      appVersion?: string;
      installPath?: string;
      message: string;
    }
  | {
      ok: false;
      status:
        | "unavailable"
        | "updateRequired"
        | "unsupportedNewer"
        | "invalidHostInfo";
      error:
        | "NATIVE_HOST_UNAVAILABLE"
        | "NATIVE_HOST_UPDATE_REQUIRED"
        | "NATIVE_HOST_UNSUPPORTED"
        | "UNKNOWN_ERROR";
      message: string;
      retryable: boolean;
    };

export type ProviderStatus =
  | {
      ok: true;
      providers: NativeProviderStatusResponse["providers"];
    }
  | {
      ok: false;
      error: "NATIVE_HOST_UNAVAILABLE" | "UNKNOWN_ERROR";
      message: string;
      retryable: boolean;
    };

export type ProviderModelsStatus =
  | {
      ok: true;
      catalog: ProviderModelCatalog;
    }
  | {
      ok: false;
      provider: ProviderId;
      error: "NATIVE_HOST_UNAVAILABLE" | "PROVIDER_UNAVAILABLE" | "UNKNOWN_ERROR";
      message: string;
      retryable: boolean;
      fallbackCatalog: ProviderModelCatalog;
    };

export type NativeTranslationStatus =
  | {
      ok: true;
      provider: ProviderId;
      translatedText: string;
      cached: boolean;
      elapsedMs: number;
    }
  | {
      ok: false;
      provider?: ProviderId;
      error: ExtensionTranslationError;
      message: string;
      retryable: boolean;
      elapsedMs?: number;
    };

type OmitResponseEnvelope<T> = T extends unknown
  ? Omit<T, "type" | "requestId">
  : never;

export type SubtitleCacheStatus =
  OmitResponseEnvelope<SubtitleTranslationCacheResponse>;

export type SubtitleTranslationStatus =
  OmitResponseEnvelope<SubtitleTranslationResultResponse>;
type SubtitleTranslationFailure = Extract<
  SubtitleTranslationStatus,
  { ok: false }
>;

function createUnavailableStatus(message: string): NativeHostStatus {
  return {
    ok: false,
    status: "unavailable",
    error: "NATIVE_HOST_UNAVAILABLE",
    message,
    retryable: true
  };
}

function createProviderStatusUnavailable(message: string): ProviderStatus {
  return {
    ok: false,
    error: "NATIVE_HOST_UNAVAILABLE",
    message,
    retryable: true
  };
}

function createTranslationUnavailable(message: string): NativeTranslationStatus {
  return {
    ok: false,
    error: "NATIVE_HOST_UNAVAILABLE",
    message: toUserFacingTranslationMessage("NATIVE_HOST_UNAVAILABLE", message),
    retryable: true
  };
}

function isHostInfo(
  response: NativeResponse
): response is NativeHostInfoResponse {
  return response.type === "HOST_INFO_RESULT";
}

function isProviderStatus(
  response: NativeResponse
): response is NativeProviderStatusResponse {
  return response.type === "PROVIDER_STATUS_RESULT" && response.ok === true;
}

function isProviderModelsResult(
  response: NativeResponse
): response is NativeProviderModelsResponse {
  return response.type === "PROVIDER_MODELS_RESULT";
}

function isTranslateResult(
  response: NativeResponse
): response is NativeTranslateResultResponse {
  return response.type === "TRANSLATE_RESULT";
}

function isSubtitleCacheResult(
  response: NativeResponse
): response is NativeSubtitleCacheResponse {
  return response.type === "SUBTITLE_CACHE_RESULT";
}

function isSubtitleCacheWriteResult(
  response: NativeResponse
): response is NativeSubtitleCacheWriteResponse {
  return response.type === "SUBTITLE_CACHE_WRITE_RESULT";
}

function isSubtitleTranslateResult(
  response: NativeResponse
): response is NativeSubtitleTranslateResponse {
  return response.type === "SUBTITLE_TRANSLATE_RESULT";
}

function isCacheClearResult(
  response: NativeResponse
): response is NativeCacheClearResponse {
  return response.type === "CACHE_CLEAR_RESULT";
}

function isUnsupportedHostInfoError(response: NativeResponse): boolean {
  return response.type === "ERROR" && response.error === "UNSUPPORTED_MESSAGE";
}

function appendProviderDetail(summary: string, fallback: string): string {
  const detail = fallback.trim();

  if (!detail || detail === summary) {
    return summary;
  }

  return `${summary} ${detail}`;
}

function toUserFacingTranslationMessage(
  error: string,
  fallback: string,
  provider?: ProviderId | ProviderSelection
): string {
  const providerLabel = provider ? getProviderLabel(provider) : "Provider";

  switch (error) {
    case "PROVIDER_NOT_FOUND":
      return appendProviderDetail(
        `${providerLabel}를 찾을 수 없습니다.`,
        provider ? formatProviderUnavailableMessage(provider, error) : fallback
      );
    case "PROVIDER_TIMEOUT":
      return appendProviderDetail(
        `${providerLabel} 번역 시간이 초과되었습니다.`,
        fallback
      );
    case "PROVIDER_EXIT_NONZERO":
      return appendProviderDetail(
        `${providerLabel} 실행에 실패했습니다.`,
        fallback
      );
    case "PROVIDER_OUTPUT_PARSE_FAILED":
      return appendProviderDetail(
        `${providerLabel} 번역 결과를 읽지 못했습니다.`,
        fallback
      );
    case "CACHE_ERROR":
      return "번역 캐시를 처리하지 못했습니다.";
    case "NATIVE_HOST_UNAVAILABLE":
      return "Native Host에 연결할 수 없습니다.";
    case "NATIVE_HOST_UPDATE_REQUIRED":
      return "Native Host 업데이트가 필요합니다.";
    case "NATIVE_HOST_UNSUPPORTED":
      return "Native Host 버전이 이 확장 프로그램과 호환되지 않습니다.";
    default:
      return fallback || "번역에 실패했습니다.";
  }
}

function toExtensionTranslationError(error: string): ExtensionTranslationError {
  switch (error) {
    case "NO_TRANSLATION_TARGET":
    case "NATIVE_HOST_UNAVAILABLE":
    case "NATIVE_HOST_UPDATE_REQUIRED":
    case "NATIVE_HOST_UNSUPPORTED":
    case "PROVIDER_NOT_FOUND":
    case "PROVIDER_UNAVAILABLE":
    case "PROVIDER_TIMEOUT":
    case "PROVIDER_EXIT_NONZERO":
    case "PROVIDER_OUTPUT_PARSE_FAILED":
    case "CACHE_ERROR":
      return error;
    default:
      return "UNKNOWN_ERROR";
  }
}

function toExtensionSubtitleTranslationError(
  error: string
): Extract<SubtitleTranslationStatus, { ok: false }>["error"] {
  switch (error) {
    case "NATIVE_HOST_UNAVAILABLE":
    case "NATIVE_HOST_UPDATE_REQUIRED":
    case "NATIVE_HOST_UNSUPPORTED":
    case "PROVIDER_NOT_FOUND":
    case "PROVIDER_TIMEOUT":
    case "PROVIDER_EXIT_NONZERO":
    case "PROVIDER_OUTPUT_PARSE_FAILED":
    case "CACHE_ERROR":
      return error;
    default:
      return "UNKNOWN_ERROR";
  }
}

function nativeHostStatusFromHostInfo(
  response: NativeHostInfoResponse
): NativeHostStatus {
  if (!response.ok) {
    return {
      ok: false,
      status: "invalidHostInfo",
      error: "UNKNOWN_ERROR",
      message: response.message,
      retryable: false
    };
  }

  const compatibility = evaluateNativeHostCompatibility(response);

  if (compatibility.ok) {
    return {
      ok: true,
      status: "ready",
      hostVersion: response.hostVersion,
      bridgeVersion: response.bridgeVersion,
      protocolVersion: response.protocolVersion,
      appVersion: response.appVersion,
      installPath: response.installPath,
      message: compatibility.message
    };
  }

  if (compatibility.status === "updateRequired") {
    return {
      ok: false,
      status: "updateRequired",
      error: "NATIVE_HOST_UPDATE_REQUIRED",
      message: compatibility.message,
      retryable: false
    };
  }

  if (compatibility.status === "unsupportedNewer") {
    return {
      ok: false,
      status: "unsupportedNewer",
      error: "NATIVE_HOST_UNSUPPORTED",
      message: compatibility.message,
      retryable: false
    };
  }

  return {
    ok: false,
    status: "invalidHostInfo",
    error: "UNKNOWN_ERROR",
    message: compatibility.message,
    retryable: true
  };
}

function createTranslationBlockedByNativeHost(
  status: Extract<NativeHostStatus, { ok: false }>
): Extract<NativeTranslationStatus, { ok: false }> {
  return {
    ok: false,
    error:
      status.error === "NATIVE_HOST_UPDATE_REQUIRED" ||
      status.error === "NATIVE_HOST_UNSUPPORTED"
        ? status.error
        : "NATIVE_HOST_UNAVAILABLE",
    message: toUserFacingTranslationMessage(status.error, status.message),
    retryable: status.retryable
  };
}

function createSubtitleTranslationBlockedByNativeHost(
  status: Extract<NativeHostStatus, { ok: false }>
): Extract<SubtitleTranslationStatus, { ok: false }> {
  return {
    ok: false,
    error:
      status.error === "NATIVE_HOST_UPDATE_REQUIRED" ||
      status.error === "NATIVE_HOST_UNSUPPORTED"
        ? status.error
        : "NATIVE_HOST_UNAVAILABLE",
    message: toUserFacingTranslationMessage(status.error, status.message),
    retryable: status.retryable
  };
}

function createDebugRequestId(requestId: string, event: string): string {
  return `${requestId}:${event}:${Date.now()}`;
}

function writeDebugLogEventDirect(
  debugLogging: boolean,
  requestId: string,
  event: string,
  fields: NativeDebugLogFields = {}
): void {
  if (!debugLogging) {
    return;
  }

  void sendNativeHostMessage({
    type: "WRITE_DEBUG_LOG",
    requestId: createDebugRequestId(requestId, event),
    event,
    fields
  }).catch(() => undefined);
}

function createTranslationTimeline(
  debugLogging: boolean,
  requestId: string,
  startedAt: number,
  fields: NativeDebugLogFields
): {
  mark: (name: string, fields?: NativeDebugLogFields) => void;
  flush: () => void;
} {
  const timelineFields: NativeDebugLogFields = { ...fields };

  return {
    mark(name, fields = {}) {
      if (!debugLogging) {
        return;
      }

      timelineFields[`${name}Ms`] = Date.now() - startedAt;

      for (const [key, value] of Object.entries(fields)) {
        timelineFields[`${name}${key[0]?.toUpperCase() ?? ""}${key.slice(1)}`] =
          value;
      }
    },
    flush() {
      writeDebugLogEventDirect(
        debugLogging,
        requestId,
        "translation.timeline.background",
        timelineFields
      );
    }
  };
}

export async function checkNativeHost(
  requestId: string
): Promise<NativeHostStatus> {
  const request: NativeRequest = {
    type: "HOST_INFO",
    requestId
  };

  try {
    const response = await sendStatusCheckMessageWithRetry(request);

    if (response && isHostInfo(response) && response.requestId === requestId) {
      return nativeHostStatusFromHostInfo(response);
    }

    if (!response) {
      return createUnavailableStatus("Native host did not respond.");
    }

    if (isUnsupportedHostInfoError(response)) {
      return {
        ok: false,
        status: "updateRequired",
        error: "NATIVE_HOST_UPDATE_REQUIRED",
        message:
          "Native Host update required. Installed host does not support version handshake.",
        retryable: false
      };
    }

    return {
      ok: false,
      status: "invalidHostInfo",
      error: "UNKNOWN_ERROR",
      message: "Native host returned an invalid HOST_INFO response.",
      retryable: true
    };
  } catch (error) {
    const message =
      error instanceof Error ? error.message : "Native host unavailable.";

    return createUnavailableStatus(message);
  }
}

export async function checkProviderStatus(
  requestId: string,
  provider: NativeProviderStatusRequest["provider"]
): Promise<ProviderStatus> {
  const request: NativeRequest = {
    type: "PROVIDER_STATUS",
    requestId,
    provider
  };

  try {
    const response = await sendStatusCheckMessageWithRetry(request);

    if (
      response &&
      isProviderStatus(response) &&
      response.requestId === requestId
    ) {
      return {
        ok: true,
        providers: response.providers
      };
    }

    if (!response) {
      return createProviderStatusUnavailable("Native host did not respond.");
    }

    return {
      ok: false,
      error: "UNKNOWN_ERROR",
      message: "Native host returned an invalid provider status response.",
      retryable: true
    };
  } catch (error) {
    const message =
      error instanceof Error ? error.message : "Native host unavailable.";

    return createProviderStatusUnavailable(message);
  }
}

export async function getProviderModels(
  requestId: string,
  provider: ProviderSelection
): Promise<ProviderModelsStatus> {
  const providerId = resolveProviderForModel(provider);
  const fallbackCatalog = getFallbackModelCatalog(providerId);
  const request: NativeRequest = {
    type: "PROVIDER_MODELS",
    requestId,
    provider
  };

  try {
    const response = await sendStatusCheckMessageWithRetry(request);

    if (
      response &&
      isProviderModelsResult(response) &&
      response.ok &&
      response.requestId === requestId &&
      response.catalog.provider === providerId
    ) {
      const catalog = response.catalog;
      // Protocol v3 helpers shipped before Luna still recommend Spark.
      if (providerId === "codex" && catalog.defaultModel === "gpt-5.3-codex-spark") {
        if (catalog.source === "fallback") {
          return { ok: true, catalog: fallbackCatalog };
        }
        const luna = fallbackCatalog.defaultModel;
        if (catalog.models.some((model) => model.value === luna)) {
          return {
            ok: true,
            catalog: {
              ...catalog,
              defaultModel: luna,
              models: catalog.models.map((model) => ({
                ...model, recommended: model.value === luna
              }))
            }
          };
        }
      }
      // Older helpers represent the explicit CLI-default option with an empty value.
      if (catalog.source === "fallback" && catalog.models.some((model) => model.value === "")) {
        return { ok: true, catalog: fallbackCatalog };
      }
      return { ok: true, catalog };
    }

    if (!response) {
      return {
        ok: false,
        provider: providerId,
        error: "NATIVE_HOST_UNAVAILABLE",
        message: "Native host did not respond. Showing fallback model aliases.",
        retryable: true,
        fallbackCatalog
      };
    }

    return {
      ok: false,
      provider: providerId,
      error: "PROVIDER_UNAVAILABLE",
      message:
        "Provider model catalog is not available. Showing fallback model aliases.",
      retryable: true,
      fallbackCatalog
    };
  } catch (error) {
    return {
      ok: false,
      provider: providerId,
      error: "NATIVE_HOST_UNAVAILABLE",
      message:
        error instanceof Error
          ? error.message
          : "Native host is not available. Showing fallback model aliases.",
      retryable: true,
      fallbackCatalog
    };
  }
}

const resolveTranslationModel = createTranslationModelResolver(async (provider) => {
  const status = await getProviderModels(crypto.randomUUID(), provider);
  return (status.ok ? status.catalog : status.fallbackCatalog).defaultModel || "default";
});

export async function translateWithNativeHost(
  requestId: string,
  target: TranslationTarget
): Promise<NativeTranslationStatus> {
  const startedAt = Date.now();
  const text = target.text.trim();
  const options = (await chrome.storage.local.get(
    "hoverTransPort"
  )) as StoredOptions;
  if (!normalizeEnabled(options.hoverTransPort?.enabled)) return canceled;
  const selectedProvider = normalizeProvider(options.hoverTransPort?.provider);
  const selectedModel = await resolveTranslationModel(
    options.hoverTransPort,
    selectedProvider
  );
  const selectedTargetLang = normalizeTargetLang(
    options.hoverTransPort?.targetLang,
    getBrowserDefaultTargetLang()
  );
  const timeoutMs = normalizeTimeoutMs(options.hoverTransPort?.timeoutMs);
  const cacheEnabled = normalizeCacheEnabled(
    options.hoverTransPort?.cacheEnabled
  );
  const debugLogging = normalizeDebugLogging(
    options.hoverTransPort?.debugLogging
  );
  const timeoutMsValue = timeoutMs || DEFAULT_TIMEOUT_MS;
  const cacheEnabledValue =
    typeof cacheEnabled === "boolean" ? cacheEnabled : DEFAULT_CACHE_ENABLED;

  const timeline = createTranslationTimeline(
    debugLogging,
    requestId,
    startedAt,
    {
      mode: target.mode,
      provider: selectedProvider,
      model: selectedModel || "default",
      targetLang: selectedTargetLang,
      textLength: text.length,
      cacheEnabled: cacheEnabledValue
    }
  );
  timeline.mark("optionsLoaded");

  if (text.length < 2) {
    return {
      ok: false,
      error: "NO_TRANSLATION_TARGET",
      message: "번역할 텍스트를 찾지 못했습니다.",
      retryable: false
    };
  }

  const inflightKey = createTranslationInflightKey({
    provider: selectedProvider,
    model: selectedModel,
    sourceLang: "auto",
    targetLang: selectedTargetLang,
    text,
    cacheEnabled: cacheEnabledValue
  });

  return translationInflightRequests.run(
    inflightKey,
    async () => {
      timeline.mark("inflightStart");
      writeDebugLogEventDirect(debugLogging, requestId, "translation.inflight.start", {
        mode: target.mode
      });

      const nativeHostStatus = await checkNativeHost(`${requestId}:host-info`);

      timeline.mark("hostInfoChecked", {
        ok: nativeHostStatus.ok,
        status: nativeHostStatus.status
      });

      if (!nativeHostStatus.ok) {
        const blocked = createTranslationBlockedByNativeHost(nativeHostStatus);
        timeline.mark("inflightEnd", {
          ok: false,
          error: blocked.error
        });
        timeline.flush();
        writeDebugLogEventDirect(debugLogging, requestId, "translation.inflight.end", {
          mode: target.mode,
          ok: false,
          error: blocked.error
        });
        return blocked;
      }

      if (!(await translationAllowed())) return canceled;
      const request: NativeRequest = {
        type: "TRANSLATE",
        requestId,
        provider: selectedProvider,
        model: selectedModel,
        sourceLang: "auto",
        targetLang: selectedTargetLang,
        text,
        timeoutMs: timeoutMsValue,
        cacheEnabled: cacheEnabledValue,
        debugLogging:
          typeof debugLogging === "boolean" ? debugLogging : DEFAULT_DEBUG_LOGGING,
        context: {
          mode: target.mode
        }
      };

      try {
        const response = await sendNativeHostMessage(
          request,
          timeoutMsValue + NATIVE_TRANSLATION_OVERHEAD_MS
        );

        timeline.mark("nativeResponse", {
          responseType: response?.type ?? null,
          ok:
            response && "ok" in response && typeof response.ok === "boolean"
              ? response.ok
              : null
        });

        if (!response) {
          return createTranslationUnavailable("Native host did not respond.");
        }

        if (
          isTranslateResult(response) &&
          response.requestId === requestId &&
          response.ok
        ) {
          return {
            ok: true,
            provider: response.provider,
            translatedText: response.translatedText,
            cached: response.cached,
            elapsedMs: response.elapsedMs
          };
        }

        if (
          isTranslateResult(response) &&
          response.requestId === requestId &&
          !response.ok
        ) {
          return {
            ok: false,
            provider: response.provider,
            error: toExtensionTranslationError(response.error),
            message: toUserFacingTranslationMessage(
              response.error,
              response.message,
              response.provider ?? selectedProvider
            ),
            retryable: response.retryable,
            elapsedMs: response.elapsedMs
          };
        }

        if (response.type === "ERROR") {
          return {
            ok: false,
            error: toExtensionTranslationError(response.error),
            message: toUserFacingTranslationMessage(
              response.error,
              response.message,
              selectedProvider
            ),
            retryable: response.retryable
          };
        }

        return {
          ok: false,
          error: "UNKNOWN_ERROR",
          message: "번역 결과를 받지 못했습니다.",
          retryable: true
        };
      } catch (error) {
        const message =
          error instanceof Error ? error.message : "Native host unavailable.";

        return createTranslationUnavailable(message);
      } finally {
        timeline.mark("inflightEnd");
        timeline.flush();
        writeDebugLogEventDirect(debugLogging, requestId, "translation.inflight.end", {
          mode: target.mode
        });
      }
    },
    (request) => {
      const joinedAt = Date.now();
      void request.finally(() => {
        writeDebugLogEventDirect(
          debugLogging,
          requestId,
          "translation.inflight.joined",
          {
            mode: target.mode,
            joinWaitMs: Date.now() - joinedAt,
            elapsedMs: Date.now() - startedAt
          }
        );
      });
    }
  );
}

type SubtitleCacheInput = Omit<
  SubtitleTranslationCacheRequest,
  "type" | "requestId"
>;

type SubtitleTranslationInput = Omit<
  SubtitleTrackTranslationRequest,
  "type" | "requestId"
> & {
  chunkCountEstimate?: number;
};

export type SubtitleTranslationProgress = {
  currentChunk: number;
  totalChunks: number;
};

export type SubtitleTranslationChunkResult = SubtitleTranslationProgress & {
  provider: ProviderId;
  cues: TranslatedSubtitleCue[];
  cached: boolean;
  elapsedMs: number;
};

type SubtitleTranslationSegment = SubtitleChunk;

function planSubtitleTranslationSegments(
  cues: YouTubeSubtitleCue[],
  currentTimeMs?: number
): SubtitleTranslationSegment[] {
  return orderSubtitleChunksForPlayback(planSubtitleChunks(cues), currentTimeMs);
}

function createSubtitleSegmentCacheHash(cues: YouTubeSubtitleCue[]): string {
  const timeline = cues
    .map((cue) => `${cue.id}\t${cue.startMs}\t${cue.endMs}\t${cue.text}`)
    .join("\n");

  return `${timeline.length}:${fnv1a(timeline)}`;
}

function orderTranslatedCuesBySourceTimeline(
  sourceCues: YouTubeSubtitleCue[],
  translatedCues: TranslatedSubtitleCue[]
): TranslatedSubtitleCue[] {
  const sourceOrder = new Map(
    sourceCues.map((cue, index) => [cue.id, index] as const)
  );

  return [...translatedCues].sort((left, right) => {
    return (
      (sourceOrder.get(left.id) ?? Number.MAX_SAFE_INTEGER) -
      (sourceOrder.get(right.id) ?? Number.MAX_SAFE_INTEGER)
    );
  });
}

function getSubtitleNativeResponseTimeoutMs(timeoutMs: number): number {
  return (
    timeoutMs * SUBTITLE_NATIVE_RESPONSE_TIMEOUT_MULTIPLIER +
    SUBTITLE_NATIVE_RESPONSE_TIMEOUT_OVERHEAD_MS
  );
}

function createSubtitleChunkFailure(
  response: NativeResponse | undefined,
  requestId: string,
  selectedProvider: ProviderSelection
): SubtitleTranslationFailure {
  if (
    response &&
    isSubtitleTranslateResult(response) &&
    response.requestId === requestId &&
    !response.ok
  ) {
    return {
      ok: false,
      provider: response.provider,
      error: toExtensionSubtitleTranslationError(response.error),
      message: toUserFacingTranslationMessage(
        response.error,
        response.message,
        response.provider ?? selectedProvider
      ),
      retryable: response.retryable,
      elapsedMs: response.elapsedMs
    };
  }

  if (response?.type === "ERROR") {
    return {
      ok: false,
      error: toExtensionSubtitleTranslationError(response.error),
      message: toUserFacingTranslationMessage(
        response.error,
        response.message,
        selectedProvider
      ),
      retryable: response.retryable
    };
  }

  return {
    ok: false,
    error: response ? "UNKNOWN_ERROR" : "NATIVE_HOST_UNAVAILABLE",
    message: response
      ? "Native host returned an invalid subtitle translation response."
      : "Native helper response timed out before subtitle translation finished.",
    retryable: true
  };
}

function createSubtitleChunkFailureWithContext(
  failure: SubtitleTranslationFailure,
  currentChunk: number,
  totalChunks: number
): SubtitleTranslationFailure {
  return {
    ...failure,
    message: createSubtitleChunkFailureMessage(failure, currentChunk, totalChunks)
  };
}

function createSubtitleChunkFailureMessage(
  failure: SubtitleTranslationFailure,
  currentChunk: number,
  totalChunks: number
): string {
  const chunkLabel = `${currentChunk}/${totalChunks} 구간`;

  if (failure.error === "PROVIDER_TIMEOUT") {
    return `${chunkLabel} 번역 시간이 초과되었습니다. ${failure.message}`;
  }

  return `${chunkLabel} 번역에 실패했습니다. ${failure.message}`;
}

function shouldAbortSubtitleTranslationAfterChunkFailure(
  failure: SubtitleTranslationFailure
): boolean {
  switch (failure.error) {
    case "PROVIDER_TIMEOUT":
      return true;
    default:
      return false;
  }
}

function shouldContinueAfterSubtitleChunkFailure(
  failure: SubtitleTranslationFailure
): boolean {
  return (
    failure.error === "PROVIDER_EXIT_NONZERO" ||
    failure.error === "PROVIDER_OUTPUT_PARSE_FAILED"
  );
}

function fnv1a(input: string): string {
  let hash = 2166136261;

  for (let index = 0; index < input.length; index += 1) {
    hash ^= input.charCodeAt(index);
    hash = Math.imul(hash, 16777619);
  }

  return (hash >>> 0).toString(36);
}

export async function getSubtitleTranslationCache(
  requestId: string,
  input: SubtitleCacheInput
): Promise<SubtitleCacheStatus> {
  const stored = (await chrome.storage.local.get("hoverTransPort")) as StoredOptions;
  if (!normalizeEnabled(stored.hoverTransPort?.enabled) ||
      !normalizeCacheEnabled(stored.hoverTransPort?.cacheEnabled)) return canceled;
  const nativeHostStatus = await checkNativeHost(`${requestId}:host-info`);

  if (!nativeHostStatus.ok) {
    return {
      ok: false,
      error:
        nativeHostStatus.error === "NATIVE_HOST_UPDATE_REQUIRED" ||
        nativeHostStatus.error === "NATIVE_HOST_UNSUPPORTED"
          ? nativeHostStatus.error
          : "NATIVE_HOST_UNAVAILABLE",
      message: nativeHostStatus.message,
      retryable: nativeHostStatus.retryable
    };
  }

  const request: NativeRequest = {
    type: "GET_SUBTITLE_TRANSLATION_CACHE",
    requestId,
    provider: input.provider,
    model: input.model,
    targetLang: input.targetLang,
    videoId: input.videoId,
    sourceTrackIdentity: input.sourceTrackIdentity,
    sourceTimelineHash: input.sourceTimelineHash,
    promptVersion: input.promptVersion
  };

  try {
    const response = await sendNativeHostMessage(request);

    if (
      response &&
      isSubtitleCacheResult(response) &&
      response.requestId === requestId &&
      response.ok &&
      response.cached
    ) {
      return {
        ok: true,
        cached: true,
        cues: response.cues
      };
    }

    if (
      response &&
      isSubtitleCacheResult(response) &&
      response.requestId === requestId &&
      response.ok &&
      !response.cached
    ) {
      return {
        ok: true,
        cached: false
      };
    }

    if (
      response &&
      isSubtitleCacheResult(response) &&
      response.requestId === requestId &&
      !response.ok
    ) {
      return {
        ok: false,
        error: response.error === "CACHE_ERROR" ? "CACHE_ERROR" : "UNKNOWN_ERROR",
        message: response.message,
        retryable: response.retryable
      };
    }

    return {
      ok: false,
      error: response ? "UNKNOWN_ERROR" : "NATIVE_HOST_UNAVAILABLE",
      message: response
        ? "Native host returned an invalid subtitle cache response."
        : "Native host did not respond.",
      retryable: true
    };
  } catch (error) {
    return {
      ok: false,
      error: "NATIVE_HOST_UNAVAILABLE",
      message:
        error instanceof Error ? error.message : "Native host is not available.",
      retryable: true
    };
  }
}

async function writeSubtitleTranslationCache(
  requestId: string,
  input: SubtitleTranslationInput,
  translatedCues: TranslatedSubtitleCue[],
  debugLogging: boolean
): Promise<void> {
  const request: NativeRequest = {
    type: "WRITE_SUBTITLE_TRANSLATION_CACHE",
    requestId,
    provider: input.provider,
    model: input.model,
    targetLang: input.targetLang,
    videoId: input.videoId,
    sourceTrackIdentity: input.sourceTrackIdentity,
    sourceTimelineHash: input.sourceTimelineHash,
    promptVersion: input.promptVersion,
    sourceCues: input.cues,
    translatedCues
  };

  try {
    const response = await sendNativeHostMessage(
      request,
      SUBTITLE_CACHE_WRITE_TIMEOUT_MS
    );

    if (
      response &&
      isSubtitleCacheWriteResult(response) &&
      response.requestId === requestId &&
      response.ok
    ) {
      writeDebugLogEventDirect(
        debugLogging,
        requestId,
        "youtube.subtitle.cache_write_result",
        { ok: true }
      );
      return;
    }

    writeDebugLogEventDirect(
      debugLogging,
      requestId,
      "youtube.subtitle.cache_write_result",
      {
        ok: false,
        error:
          response && isSubtitleCacheWriteResult(response) && !response.ok
            ? response.error
            : "UNKNOWN_ERROR",
        message:
          response && isSubtitleCacheWriteResult(response) && !response.ok
            ? response.message
            : response
              ? "Native host returned an invalid subtitle cache write response."
              : "Native host did not respond."
      }
    );
  } catch (error) {
    writeDebugLogEventDirect(
      debugLogging,
      requestId,
      "youtube.subtitle.cache_write_result",
      {
        ok: false,
        error: "NATIVE_HOST_UNAVAILABLE",
        message:
          error instanceof Error ? error.message : "Native host is not available."
      }
    );
  }
}

export async function translateSubtitleTrack(
  requestId: string,
  input: SubtitleTranslationInput,
  onProgress?: (progress: SubtitleTranslationProgress) => void,
  onChunkResult?: (result: SubtitleTranslationChunkResult) => void,
  signal?: AbortSignal
): Promise<SubtitleTranslationStatus> {
  if (input.cues.length === 0) {
    return {
      ok: false,
      error: "UNKNOWN_ERROR",
      message: "번역할 YouTube 자막 내용이 없습니다.",
      retryable: false
    };
  }

  const options = (await chrome.storage.local.get(
    "hoverTransPort"
  )) as StoredOptions;
  if (!normalizeEnabled(options.hoverTransPort?.enabled) || signal?.aborted) return canceled;
  const selectedProvider = normalizeProvider(
    input.provider ?? options.hoverTransPort?.provider
  );
  const selectedModel =
    input.model?.trim() || await resolveTranslationModel(options.hoverTransPort, selectedProvider);
  const selectedTargetLang = normalizeTargetLang(
    input.targetLang,
    getBrowserDefaultTargetLang()
  );
  const timeoutMsValue = normalizeYouTubeSubtitleTimeoutMs(
    input.timeoutMs ?? options.hoverTransPort?.youtubeSubtitleTimeoutMs
  );
  const cacheEnabledValue =
    input.cacheEnabled !== false && normalizeCacheEnabled(options.hoverTransPort?.cacheEnabled);
  const debugLoggingValue =
    input.debugLogging !== false && normalizeDebugLogging(options.hoverTransPort?.debugLogging);
  if (signal?.aborted) return canceled;
  const nativeHostStatus = await checkNativeHost(`${requestId}:host-info`);

  if (!nativeHostStatus.ok) {
    return createSubtitleTranslationBlockedByNativeHost(nativeHostStatus);
  }

  try {
    const chunks = planSubtitleTranslationSegments(
      input.cues,
      input.currentTimeMs
    );
    const translatedCues: TranslatedSubtitleCue[] = [];
    const failedChunks: Array<Extract<SubtitleTranslationStatus, { ok: false }>> =
      [];
    let elapsedMs = 0;
    let responseProvider: ProviderId = resolveProviderForModel(selectedProvider);
    let allChunksCached = true;

    for (let index = 0; index < chunks.length; index += 1) {
      if (signal?.aborted) return canceled;
      const chunk = chunks[index];
      const currentChunk = index + 1;
      const totalChunks = chunks.length;
      onProgress?.({
        currentChunk,
        totalChunks
      });
      const segmentTimelineHash = createSubtitleSegmentCacheHash(chunk.cues);
      const chunkRequestId = `${requestId}:chunk-${currentChunk}-of-${totalChunks}`;
      let finalFailure: Extract<SubtitleTranslationStatus, { ok: false }> | null =
        null;

      for (let attempt = 1; attempt <= SUBTITLE_CHUNK_MAX_ATTEMPTS; attempt += 1) {
        const request: NativeRequest = {
          type: "TRANSLATE_SUBTITLES",
          requestId:
            attempt === 1 ? chunkRequestId : `${chunkRequestId}:retry-${attempt}`,
          provider: selectedProvider,
          model: selectedModel,
          targetLang: selectedTargetLang,
          videoId: input.videoId,
          sourceTrackIdentity: input.sourceTrackIdentity,
          sourceTimelineHash: `${input.sourceTimelineHash}:segment:${chunk.index}:${segmentTimelineHash}`,
          promptVersion: input.promptVersion,
          cues: chunk.cues,
          contextBefore: chunk.contextBefore,
          contextAfter: chunk.contextAfter,
          timeoutMs: timeoutMsValue,
          cacheEnabled: cacheEnabledValue,
          debugLogging: debugLoggingValue
        };
        const response = await sendNativeHostMessage(
          request,
          getSubtitleNativeResponseTimeoutMs(timeoutMsValue)
        );
        if (signal?.aborted) return canceled;

        if (
          response &&
          isSubtitleTranslateResult(response) &&
          response.requestId === request.requestId &&
          response.ok
        ) {
          responseProvider = response.provider;
          translatedCues.push(...response.cues);
          elapsedMs += response.elapsedMs;
          allChunksCached = allChunksCached && response.cached && attempt === 1;
          onChunkResult?.({
            currentChunk,
            totalChunks,
            provider: response.provider,
            cues: response.cues,
            cached: response.cached,
            elapsedMs: response.elapsedMs
          });
          finalFailure = null;
          break;
        }

        const failure = createSubtitleChunkFailure(
          response,
          request.requestId,
          selectedProvider
        );
        elapsedMs += failure.elapsedMs ?? 0;

        finalFailure = createSubtitleChunkFailureWithContext(
          failure,
          currentChunk,
          totalChunks
        );
        break;
      }

      if (!finalFailure) {
        continue;
      }

      writeDebugLogEventDirect(
        debugLoggingValue,
        requestId,
        "subtitle_translation.chunk_error",
        {
          currentChunk,
          totalChunks,
          error: finalFailure.error,
          message: finalFailure.message,
          retryable: finalFailure.retryable
        }
      );
      failedChunks.push(finalFailure);

      if (shouldAbortSubtitleTranslationAfterChunkFailure(finalFailure)) {
        return finalFailure;
      }

      if (!shouldContinueAfterSubtitleChunkFailure(finalFailure)) {
        break;
      }
    }

    if (translatedCues.length === 0) {
      return (
        failedChunks[0] ?? {
          ok: false,
          error: "UNKNOWN_ERROR",
          message: "자막 번역 결과를 받지 못했습니다.",
          retryable: true
        }
      );
    }

    const orderedTranslatedCues = orderTranslatedCuesBySourceTimeline(
      input.cues,
      translatedCues
    );

    if (cacheEnabledValue && failedChunks.length === 0) {
      void writeSubtitleTranslationCache(
        `${requestId}:full-cache-write`,
        { ...input, model: selectedModel },
        orderedTranslatedCues,
        debugLoggingValue
      );
    }

    return {
      ok: true,
      provider: responseProvider,
      cues: orderedTranslatedCues,
      cached: allChunksCached && failedChunks.length === 0,
      elapsedMs,
      partial: failedChunks.length > 0,
      failedChunkCount: failedChunks.length,
      message:
        failedChunks.length > 0
          ? createSubtitlePartialFailureMessage(failedChunks)
          : undefined
    };
  } catch (error) {
    return {
      ok: false,
      error: "NATIVE_HOST_UNAVAILABLE",
      message:
        error instanceof Error ? error.message : "Native host is not available.",
      retryable: true
    };
  }
}

function createSubtitlePartialFailureMessage(
  failedChunks: Array<Extract<SubtitleTranslationStatus, { ok: false }>>
): string {
  const count = failedChunks.length;
  const firstReason = failedChunks[0]?.message.trim();
  const prefix = `${count}개 구간 번역에 실패했습니다.`;
  const fallback = "해당 구간은 원문 자막으로 표시됩니다.";

  if (!firstReason) {
    return `${prefix} ${fallback}`;
  }

  return `${prefix} 첫 실패 사유: ${firstReason} ${fallback}`;
}

export async function clearTranslationCache(
  requestId: string
): Promise<
  | { ok: true; deletedRows: number }
  | {
      ok: false;
      error: "NATIVE_HOST_UNAVAILABLE" | "CACHE_ERROR" | "UNKNOWN_ERROR";
      message: string;
      retryable: boolean;
    }
> {
  const request: NativeRequest = {
    type: "CLEAR_TRANSLATION_CACHE",
    requestId
  };

  try {
    const response = await sendNativeHostMessage(request);

    if (
      response &&
      isCacheClearResult(response) &&
      response.requestId === requestId &&
      response.ok
    ) {
      return {
        ok: true,
        deletedRows: response.deletedRows
      };
    }

    if (
      response &&
      isCacheClearResult(response) &&
      response.requestId === requestId &&
      !response.ok
    ) {
      return {
        ok: false,
        error:
          response.error === "CACHE_ERROR" ? "CACHE_ERROR" : "UNKNOWN_ERROR",
        message: response.message,
        retryable: response.retryable
      };
    }

    if (!response) {
      return {
        ok: false,
        error: "NATIVE_HOST_UNAVAILABLE",
        message: "Native host did not respond.",
        retryable: true
      };
    }

    return {
      ok: false,
      error: "UNKNOWN_ERROR",
      message: "Native host returned an invalid cache clear response.",
      retryable: true
    };
  } catch (error) {
    return {
      ok: false,
      error: "NATIVE_HOST_UNAVAILABLE",
      message: error instanceof Error ? error.message : "Native host unavailable.",
      retryable: true
    };
  }
}
