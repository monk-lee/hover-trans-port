import { createRequestId } from "../shared/requestId";
import { getHoverBlockTarget } from "./blockExtractor";
import {
  BubbleRenderer,
  type BubbleDismissReason
} from "./bubbleRenderer";
import { HoverTracker } from "./hoverTracker";
import { InlineRenderer } from "./inlineRenderer";
import { installHotkeyTrigger } from "./leftControlTrigger";
import { getSelectionTarget } from "./selectionExtractor";
import {
  getSelectionTargetKeyPrefix,
  getTargetKey,
  hasTargetSourceElement
} from "./targetIdentity";
import type {
  DebugLogFields,
  ExtensionRequest,
  ExtensionResponse,
  TranslationResultResponse,
  TranslationTarget
} from "../shared/messages";
import {
  DEFAULT_TRIGGER_HOTKEY,
  normalizeEnabled,
  normalizeTriggerHotkey,
  subtitleSettingsChanged,
  translationSettingsChanged,
  type HoverTransPortOptions,
  type StoredOptions,
  type TriggerHotkey
} from "../shared/options";
import { startYouTubeSubtitleSession } from "./youtubeSubtitleSession";

const hoverTracker = new HoverTracker();
const inlineRenderer = new InlineRenderer();
const selectionResults = new Map<string, string>();
let visibleSelectionBubbleKey: string | null = null;
const bubbleRenderer = new BubbleRenderer(handleSelectionBubbleDismissed);
const TRANSLATION_STATUS_LOADING = "loading";
const TRANSLATION_STATUS_SUCCESS = "success";
const TRANSLATION_STATUS_ERROR = "error";
const TRANSLATION_STATUS_HIDDEN = "hidden";
type TranslationStateStatus =
  | typeof TRANSLATION_STATUS_LOADING
  | typeof TRANSLATION_STATUS_SUCCESS
  | typeof TRANSLATION_STATUS_ERROR
  | typeof TRANSLATION_STATUS_HIDDEN;

type TranslationState = {
  status: TranslationStateStatus;
  requestId?: string;
};

const translationStates = new Map<string, TranslationState>();
let activeTriggerHotkey: TriggerHotkey = DEFAULT_TRIGGER_HOTKEY;
let uninstallTranslationTrigger: (() => void) | null = null;

function isExtensionContextInvalidated(error: unknown): boolean {
  const message =
    typeof error === "object" && error && "message" in error
      ? String((error as { message?: unknown }).message ?? "")
      : String(error);

  return message.toLowerCase().includes("extension context invalidated");
}

window.addEventListener("unhandledrejection", (event) => {
  if (isExtensionContextInvalidated(event.reason)) {
    event.preventDefault();
  }
});

function hasActiveSelection(): boolean {
  const selection = window.getSelection();

  return Boolean(selection && selection.rangeCount > 0 && !selection.isCollapsed);
}

function getCurrentTranslationTarget(): TranslationTarget | null {
  const selectionTarget = getSelectionTarget();

  if (selectionTarget || hasActiveSelection()) {
    return selectionTarget;
  }

  return getHoverBlockTarget(hoverTracker.getCurrentElement());
}

function isTranslationResult(
  response: ExtensionResponse | undefined
): response is TranslationResultResponse {
  return response?.type === "TRANSLATE_RESULT";
}

function areTriggerHotkeysEqual(
  left: TriggerHotkey,
  right: TriggerHotkey
): boolean {
  return JSON.stringify(left) === JSON.stringify(right);
}

function installTranslationTrigger(hotkey: TriggerHotkey): void {
  if (
    uninstallTranslationTrigger &&
    areTriggerHotkeysEqual(activeTriggerHotkey, hotkey)
  ) {
    return;
  }

  uninstallTranslationTrigger?.();
  activeTriggerHotkey = hotkey;
  uninstallTranslationTrigger = installHotkeyTrigger(() => {
    void handleTranslateTrigger().catch(() => undefined);
  }, hotkey);
}

let appliedOptions: HoverTransPortOptions | undefined;
let settingsLoaded = false;
let stopSubtitles: (() => void) | undefined;

function applyOptions(options: HoverTransPortOptions = {}): void {
  const enabled = normalizeEnabled(options.enabled);
  if (!settingsLoaded || subtitleSettingsChanged(appliedOptions, options)) {
    stopSubtitles?.();
    stopSubtitles = enabled ? startYouTubeSubtitleSession() : undefined;
  }
  if (settingsLoaded && translationSettingsChanged(appliedOptions, options)) {
    clearVisibleSelectionBubble();
    selectionResults.clear();
    translationStates.clear();
    inlineRenderer.clear();
  }
  settingsLoaded = true;
  appliedOptions = options;
  if (!enabled) {
    hoverTracker.stop();
    uninstallTranslationTrigger?.();
    uninstallTranslationTrigger = null;
    return;
  }
  if (!uninstallTranslationTrigger) hoverTracker.start();
  installTranslationTrigger(normalizeTriggerHotkey(options.triggerHotkey));
}

function describeTarget(target: TranslationTarget): DebugLogFields {
  return {
    ownerKey: target.sourceElement.ownerKey,
    mode: target.mode,
    tagName: target.sourceElement.tagName,
    textLength: target.text.length,
    inlineAnnotationCount: target.inlineAnnotations?.length ?? 0
  };
}

function writeContentDebugEvent(
  event: string,
  fields: DebugLogFields = {}
): void {
  const requestId = createRequestId();

  void chrome.runtime
    .sendMessage<ExtensionRequest, ExtensionResponse>({
      type: "WRITE_DEBUG_LOG_EVENT",
      requestId,
      event,
      fields
    })
    .catch(() => undefined);
}

function setTranslationState(
  target: TranslationTarget,
  status: TranslationStateStatus,
  requestId?: string
): void {
  const state: TranslationState = { status };

  if (requestId) {
    state.requestId = requestId;
  }

  translationStates.set(getTargetKey(target), state);
  writeContentDebugEvent(`content.state.${status}`, {
    ...describeTarget(target),
    translationRequestId: requestId ?? null
  });
}

function clearTranslationState(
  target: TranslationTarget,
  event: string,
  fields: DebugLogFields = {}
): void {
  translationStates.delete(getTargetKey(target));
  writeContentDebugEvent(event, {
    ...describeTarget(target),
    ...fields
  });
}

function clearOtherSelectionTranslationStates(target: TranslationTarget): void {
  const selectionKeyPrefix = getSelectionTargetKeyPrefix(target);

  if (!selectionKeyPrefix) {
    return;
  }

  const targetKey = getTargetKey(target);

  translationStates.delete(target.sourceElement.ownerKey);

  for (const key of translationStates.keys()) {
    if (key !== targetKey && key.startsWith(selectionKeyPrefix)) {
      translationStates.delete(key);
    }
  }
}

function getTranslationState(target: TranslationTarget): TranslationState | null {
  return translationStates.get(getTargetKey(target)) ?? null;
}

function isActiveRequest(
  target: TranslationTarget,
  requestId: string
): boolean {
  const state = getTranslationState(target);

  return (
    state?.status === TRANSLATION_STATUS_LOADING &&
    state.requestId === requestId
  );
}

function logIgnoredResponse(
  target: TranslationTarget,
  requestId: string,
  reason: string
): void {
  const state = getTranslationState(target);

  writeContentDebugEvent("content.response.ignored", {
    ...describeTarget(target),
    reason,
    translationRequestId: requestId,
    activeRequestId: state?.requestId ?? null,
    activeStatus: state?.status ?? null
  });
}

function clearVisibleSelectionBubble(): void {
  if (visibleSelectionBubbleKey) {
    translationStates.delete(visibleSelectionBubbleKey);
  }

  visibleSelectionBubbleKey = null;
  bubbleRenderer.dismiss("programmatic", { notify: false });
}

function handleSelectionBubbleDismissed(reason: BubbleDismissReason): void {
  if (reason === "programmatic") {
    return;
  }

  clearVisibleSelectionBubble();
}

function renderErrorState(
  target: TranslationTarget,
  message: string,
  requestId: string
): void {
  if (!inlineRenderer.renderError(target, message)) {
    clearTranslationState(target, "content.response.source_detached", {
      translationRequestId: requestId,
      nextStatus: TRANSLATION_STATUS_ERROR
    });
    return;
  }

  setTranslationState(target, TRANSLATION_STATUS_ERROR, requestId);
}

function renderLoadingState(target: TranslationTarget): boolean {
  if (target.mode === "selection") {
    const key = getTargetKey(target);

    if (visibleSelectionBubbleKey && visibleSelectionBubbleKey !== key) {
      clearVisibleSelectionBubble();
    }

    bubbleRenderer.show(target.anchorRect, {
      status: "loading",
      text: ""
    });
    visibleSelectionBubbleKey = key;
    return true;
  }

  clearVisibleSelectionBubble();
  return inlineRenderer.renderLoading(target);
}

function renderSuccessState(
  target: TranslationTarget,
  translatedText: string
): boolean {
  if (target.mode === "selection") {
    const key = getTargetKey(target);

    if (visibleSelectionBubbleKey && visibleSelectionBubbleKey !== key) {
      clearVisibleSelectionBubble();
    }

    bubbleRenderer.show(target.anchorRect, {
      status: "success",
      text: translatedText
    });
    visibleSelectionBubbleKey = key;
    selectionResults.set(key, translatedText);
    return true;
  }

  return inlineRenderer.renderSuccess(target, translatedText);
}

function renderTargetErrorState(
  target: TranslationTarget,
  message: string,
  requestId: string
): void {
  if (target.mode === "selection") {
    const key = getTargetKey(target);

    if (visibleSelectionBubbleKey && visibleSelectionBubbleKey !== key) {
      clearVisibleSelectionBubble();
    }

    bubbleRenderer.show(target.anchorRect, {
      status: "error",
      text: message
    });
    visibleSelectionBubbleKey = key;
    setTranslationState(target, TRANSLATION_STATUS_ERROR, requestId);
    return;
  }

  renderErrorState(target, message, requestId);
}

async function requestTranslation(target: TranslationTarget): Promise<void> {
  const requestId = createRequestId();

  if (!renderLoadingState(target)) {
    clearTranslationState(target, "content.request.source_missing", {
      translationRequestId: requestId
    });
    return;
  }

  clearOtherSelectionTranslationStates(target);
  setTranslationState(target, TRANSLATION_STATUS_LOADING, requestId);

  let response: ExtensionResponse | undefined;

  try {
    response = await chrome.runtime.sendMessage<
      ExtensionRequest,
      ExtensionResponse
    >({
      type: "TRANSLATE_CURRENT_TARGET",
      requestId,
      target
    });
  } catch {
    if (!isActiveRequest(target, requestId)) {
      logIgnoredResponse(target, requestId, "stale_after_send_error");
      return;
    }

    renderTargetErrorState(target, "번역 요청을 처리하지 못했습니다.", requestId);
    return;
  }

  if (!isActiveRequest(target, requestId)) {
    logIgnoredResponse(target, requestId, "stale_response");
    return;
  }

  if (!hasTargetSourceElement(target)) {
    clearTranslationState(target, "content.response.source_detached", {
      translationRequestId: requestId
    });
    return;
  }

  if (!isTranslationResult(response)) {
    renderTargetErrorState(target, "번역 결과를 받지 못했습니다.", requestId);
    return;
  }

  if (response.requestId !== requestId) {
    renderTargetErrorState(target, "번역 결과를 받지 못했습니다.", requestId);
    return;
  }

  if (!response.ok) {
    renderTargetErrorState(target, response.message, requestId);
    return;
  }

  if (!renderSuccessState(target, response.translatedText)) {
    clearTranslationState(target, "content.response.source_detached", {
      translationRequestId: requestId,
      nextStatus: TRANSLATION_STATUS_SUCCESS
    });
    return;
  }

  setTranslationState(target, TRANSLATION_STATUS_SUCCESS, requestId);
}

async function handleSelectionTranslateTrigger(
  target: TranslationTarget
): Promise<void> {
  const key = getTargetKey(target);
  const trackedState = getTranslationState(target);

  if (trackedState?.status === TRANSLATION_STATUS_LOADING) {
    writeContentDebugEvent("content.request.duplicate_ignored", {
      ...describeTarget(target),
      translationRequestId: trackedState.requestId ?? null
    });
    return;
  }

  if (visibleSelectionBubbleKey === key && trackedState?.status === TRANSLATION_STATUS_SUCCESS) {
    clearVisibleSelectionBubble();
    return;
  }

  // Only successful results can be shown again. A failed request is retryable
  // on the very next hotkey, including after the bubble has been dismissed.
  const previous = selectionResults.get(key);
  if (previous !== undefined) {
    renderSuccessState(target, previous);
    setTranslationState(target, TRANSLATION_STATUS_SUCCESS);
    return;
  }

  await requestTranslation(target);
}

async function handleTranslateTrigger(): Promise<void> {
  if (!normalizeEnabled(appliedOptions?.enabled)) {
    return;
  }

  const target = getCurrentTranslationTarget();

  if (!target) {
    return;
  }

  const trackedState = getTranslationState(target);

  if (target.mode === "selection") {
    await handleSelectionTranslateTrigger(target);
    return;
  }

  clearVisibleSelectionBubble();

  const renderedStatus = inlineRenderer.getRenderedStatus(target);

  if (trackedState?.status === TRANSLATION_STATUS_LOADING) {
    if (renderedStatus === TRANSLATION_STATUS_LOADING) {
      writeContentDebugEvent("content.request.duplicate_ignored", {
        ...describeTarget(target),
        translationRequestId: trackedState.requestId ?? null
      });
      return;
    }

    clearTranslationState(target, "content.state.loading_recovered", {
      staleRequestId: trackedState.requestId ?? null,
      renderedStatus: renderedStatus ?? null
    });
  }

  const toggleResult = inlineRenderer.toggleRenderedResult(target);

  if (toggleResult === "hidden") {
    setTranslationState(target, TRANSLATION_STATUS_HIDDEN);
    return;
  }

  if (toggleResult === "shown") {
    setTranslationState(target, TRANSLATION_STATUS_SUCCESS);
    return;
  }

  await requestTranslation(target);
}

chrome.storage.onChanged.addListener((changes, area) => {
  if (area === "local" && changes.hoverTransPort) {
    applyOptions(changes.hoverTransPort.newValue as HoverTransPortOptions | undefined);
  }
});
void chrome.storage.local.get("hoverTransPort")
  .then((stored: StoredOptions) => {
    if (!settingsLoaded) applyOptions(stored.hoverTransPort);
  })
  .catch(() => undefined);

chrome.runtime.onMessage.addListener(
  (
    message: ExtensionRequest,
    _sender,
    sendResponse: (response: ExtensionResponse) => void
  ) => {
    if (
      message.type === "SUBTITLE_TRANSLATION_PROGRESS" ||
      message.type === "SUBTITLE_TRANSLATION_CHUNK_RESULT"
    ) {
      return;
    }

    if (message.type !== "PING") {
      sendResponse({
        type: "ERROR",
        message: "Unsupported message type."
      });
      return;
    }

    sendResponse({
      type: "PONG",
      location: window.location.href
    });
  }
);
