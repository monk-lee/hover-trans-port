import type { ExtensionRequest, ExtensionResponse, NativeHostUpdateStoredStatus } from "../shared/messages";
import { formatNativeHostUpdateStatusForUser } from "../shared/nativeHostUpdate";
import { createRequestId } from "../shared/requestId";

const nativeHostPingButton =
  document.querySelector<HTMLButtonElement>("#native-host-ping");
const nativeHostStatus =
  document.querySelector<HTMLParagraphElement>("#native-host-status");
const nativeHostUpdateStatus = document.querySelector<HTMLParagraphElement>(
  "#native-host-update-status"
);
const nativeHostUpdateCheckButton =
  document.querySelector<HTMLButtonElement>("#native-host-update-check");
const nativeHostUpdateApplyButton =
  document.querySelector<HTMLButtonElement>("#native-host-update-apply");
const nativeHostUpdateCurrentVersion = document.querySelector<HTMLElement>(
  "#native-host-update-current-version"
);
const nativeHostUpdateLatestVersion = document.querySelector<HTMLElement>(
  "#native-host-update-latest-version"
);
const nativeHostUpdateLastChecked = document.querySelector<HTMLElement>(
  "#native-host-update-last-checked"
);
const nativeHostUpdateNextCheck = document.querySelector<HTMLElement>(
  "#native-host-update-next-check"
);
let nativeHostUpdateApplyAvailable = false;
let isApplyingNativeHostUpdate = false;

function setNativeHostStatus(message: string) {
  if (nativeHostStatus) {
    nativeHostStatus.textContent = message;
  }
}

export function setNativeHostUpdateStatus(message: string) {
  if (nativeHostUpdateStatus) {
    nativeHostUpdateStatus.textContent = message;
  }
}

function setNativeHostUpdateApplyEnabled(enabled: boolean) {
  nativeHostUpdateApplyAvailable = enabled;

  if (nativeHostUpdateApplyButton) {
    nativeHostUpdateApplyButton.disabled = !enabled;
  }
}

function setNativeHostUpdateChecking(checking: boolean) {
  if (nativeHostUpdateCheckButton) {
    nativeHostUpdateCheckButton.disabled = checking;
    nativeHostUpdateCheckButton.textContent = checking
      ? "Checking..."
      : "Check for Updates";
  }
}

function setNativeHostUpdateApplying(applying: boolean) {
  if (nativeHostUpdateApplyButton) {
    nativeHostUpdateApplyButton.disabled =
      applying || !nativeHostUpdateApplyAvailable;
    nativeHostUpdateApplyButton.textContent = applying
      ? "Updating..."
      : "Update Native Host";
  }
}

function setNativeHostUpdateMeta(
  currentVersion: string,
  latestVersion: string,
  lastChecked: string,
  nextCheck: string
) {
  if (nativeHostUpdateCurrentVersion) {
    nativeHostUpdateCurrentVersion.textContent = currentVersion;
  }

  if (nativeHostUpdateLatestVersion) {
    nativeHostUpdateLatestVersion.textContent = latestVersion;
  }

  if (nativeHostUpdateLastChecked) {
    nativeHostUpdateLastChecked.textContent = lastChecked;
  }

  if (nativeHostUpdateNextCheck) {
    nativeHostUpdateNextCheck.textContent = nextCheck;
  }
}

function formatNativeHostUpdateDateTime(timestamp: number | undefined): string {
  if (typeof timestamp !== "number" || !Number.isFinite(timestamp)) {
    return "Unknown";
  }

  const date = new Date(timestamp);

  if (!Number.isFinite(date.getTime())) {
    return "Unknown";
  }

  try {
    return new Intl.DateTimeFormat(undefined, {
      dateStyle: "medium",
      timeStyle: "short"
    }).format(date);
  } catch {
    return "Unknown";
  }
}

function formatNativeHostReadyStatus(
  response: Extract<ExtensionResponse, { type: "NATIVE_HOST_STATUS"; ok: true }>
): string {
  const details = [
    `Host ${response.hostVersion}`,
    `Protocol ${response.protocolVersion}`,
    `Bridge ${response.bridgeVersion}`
  ];

  if (response.appVersion) {
    details.push(`App ${response.appVersion}`);
  }

  return `Connected. ${details.join(" · ")}.`;
}

async function checkNativeHost() {
  const requestId = createRequestId();
  setNativeHostStatus("Checking...");

  const response = await chrome.runtime.sendMessage<
    ExtensionRequest,
    ExtensionResponse
  >({
    type: "CHECK_NATIVE_HOST",
    requestId
  });

  if (response?.type !== "NATIVE_HOST_STATUS" || response.requestId !== requestId) {
    setNativeHostStatus("Native Host check returned an invalid response.");
    return;
  }

  if (response.ok) {
    setNativeHostStatus(formatNativeHostReadyStatus(response));
    return;
  }

  if (response.error === "NATIVE_HOST_UNAVAILABLE") {
    setNativeHostStatus("Native Host is not installed or not reachable.");
    return;
  }

  if (response.error === "NATIVE_HOST_UPDATE_REQUIRED") {
    setNativeHostStatus(`${response.message} Install or update the Native Host.`);
    return;
  }

  if (response.error === "NATIVE_HOST_UNSUPPORTED") {
    setNativeHostStatus(`${response.message} Update this extension.`);
    return;
  }

  setNativeHostStatus(response.message);
}

function renderNativeHostUpdateStatus(
  status: NativeHostUpdateStoredStatus | undefined
) {
  if (!status) {
    setNativeHostUpdateStatus("Update status not checked.");
    setNativeHostUpdateMeta("Unknown", "Unknown", "Never", "Unknown");
    setNativeHostUpdateApplyEnabled(false);
    return;
  }

  const lastChecked = formatNativeHostUpdateDateTime(status.checkedAt);
  const nextCheck = formatNativeHostUpdateDateTime(status.nextCheckAt);

  if (!status.ok) {
    setNativeHostUpdateStatus(
      formatNativeHostUpdateStatusForUser(status, navigator.platform).detail
    );
    setNativeHostUpdateMeta("Unknown", "Unknown", lastChecked, nextCheck);
    setNativeHostUpdateApplyEnabled(false);
    return;
  }

  setNativeHostUpdateMeta(
    status.installedVersion,
    status.latestVersion,
    lastChecked,
    nextCheck
  );

  if (status.updateAvailable) {
    setNativeHostUpdateStatus(
      formatNativeHostUpdateStatusForUser(status, navigator.platform).detail
    );
    setNativeHostUpdateApplyEnabled(true);
    return;
  }

  setNativeHostUpdateStatus(
    formatNativeHostUpdateStatusForUser(status, navigator.platform).detail
  );
  setNativeHostUpdateApplyEnabled(false);
}

export async function loadNativeHostUpdateStatus() {
  const requestId = createRequestId();
  const response = await chrome.runtime.sendMessage<
    ExtensionRequest,
    ExtensionResponse
  >({
    type: "GET_STORED_NATIVE_HOST_UPDATE_STATUS",
    requestId
  });

  if (
    response?.type === "NATIVE_HOST_UPDATE_STATUS" &&
    response.requestId === requestId
  ) {
    renderNativeHostUpdateStatus(response.status);
  }
}

async function checkNativeHostUpdate() {
  const requestId = createRequestId();
  setNativeHostUpdateStatus("Checking for updates...");
  setNativeHostUpdateApplyEnabled(false);
  setNativeHostUpdateChecking(true);

  try {
    const response = await chrome.runtime.sendMessage<
      ExtensionRequest,
      ExtensionResponse
    >({
      type: "CHECK_NATIVE_HOST_UPDATE",
      requestId
    });

    if (
      response?.type === "NATIVE_HOST_UPDATE_STATUS" &&
      response.requestId === requestId
    ) {
      renderNativeHostUpdateStatus(response.status);
      return;
    }

    setNativeHostUpdateStatus("Could not check for updates.");
  } finally {
    setNativeHostUpdateChecking(false);
  }
}

async function getStoredNativeHostUpdateStatus() {
  const requestId = createRequestId();
  const response = await chrome.runtime.sendMessage<
    ExtensionRequest,
    ExtensionResponse
  >({
    type: "GET_STORED_NATIVE_HOST_UPDATE_STATUS",
    requestId
  });

  if (
    response?.type === "NATIVE_HOST_UPDATE_STATUS" &&
    response.requestId === requestId
  ) {
    return response.status;
  }

  return undefined;
}

async function applyNativeHostUpdate() {
  if (isApplyingNativeHostUpdate) {
    return;
  }

  isApplyingNativeHostUpdate = true;
  setNativeHostUpdateApplying(true);

  try {
    const status = await getStoredNativeHostUpdateStatus();
    const canRetry = status?.ok === true && status.updateAvailable === true;

    if (!canRetry) {
      setNativeHostUpdateStatus("No native host update is available.");
      setNativeHostUpdateApplyEnabled(false);
      return;
    }

    const requestId = createRequestId();
    setNativeHostUpdateStatus("Updating native host...");
    const response = await chrome.runtime.sendMessage<
      ExtensionRequest,
      ExtensionResponse
    >({
      type: "UPDATE_NATIVE_HOST",
      requestId,
      targetTag: status.latestTag,
      targetVersion: status.latestVersion
    });

    if (
      response?.type === "NATIVE_HOST_UPDATE_RESULT" &&
      response.requestId === requestId &&
      response.ok
    ) {
      setNativeHostUpdateStatus(
        `Updated native host to ${response.installedVersion}.`
      );
      setNativeHostUpdateApplyEnabled(false);
      await checkNativeHost();
      await checkNativeHostUpdate();
      return;
    }

    if (
      response?.type === "NATIVE_HOST_UPDATE_RESULT" &&
      response.requestId === requestId &&
      !response.ok
    ) {
      setNativeHostUpdateStatus(response.message);
      setNativeHostUpdateApplyEnabled(canRetry);
      return;
    }

    setNativeHostUpdateStatus("Native host update failed.");
    setNativeHostUpdateApplyEnabled(canRetry);
  } finally {
    isApplyingNativeHostUpdate = false;
    setNativeHostUpdateApplying(false);
  }
}

nativeHostPingButton?.addEventListener("click", () => {
  checkNativeHost().catch((error: unknown) => {
    const message = error instanceof Error ? error.message : "Unknown error";
    setNativeHostStatus(message);
  });
});

nativeHostUpdateCheckButton?.addEventListener("click", () => {
  checkNativeHostUpdate().catch((error: unknown) => {
    setNativeHostUpdateStatus(
      error instanceof Error ? error.message : "Could not check for updates."
    );
  });
});

nativeHostUpdateApplyButton?.addEventListener("click", () => {
  applyNativeHostUpdate().catch((error: unknown) => {
    setNativeHostUpdateStatus(
      error instanceof Error ? error.message : "Native host update failed."
    );
  });
});
