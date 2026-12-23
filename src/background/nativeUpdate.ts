import type {
  NativeHostUpdateErrorCode, NativeHostUpdateResponse, NativeHostUpdateStatusResponse,
  NativeRequest, NativeResponse
} from "../shared/nativeProtocol";
import type { NativeHostUpdateApplyResponse, NativeHostUpdateStoredStatus } from "../shared/messages";
import { createNativeHostUpdateMetadata } from "../shared/nativeHostUpdate";
import { sendNativeHostMessage, sendStatusCheckMessageWithRetry } from "./nativeTransport";

const NATIVE_HOST_UPDATE_STATUS_TIMEOUT_MS = 15000;
const NATIVE_HOST_UPDATE_TIMEOUT_MS = 130000;

type NativeHostUpdateApplyStatus =
  | Omit<Extract<NativeHostUpdateApplyResponse, { ok: true }>, "type" | "requestId">
  | Omit<Extract<NativeHostUpdateApplyResponse, { ok: false }>, "type" | "requestId">;

function isNativeHostUpdateStatusResult(
  response: NativeResponse
): response is NativeHostUpdateStatusResponse {
  return response.type === "NATIVE_HOST_UPDATE_STATUS_RESULT";
}

function isNativeHostUpdateResult(
  response: NativeResponse
): response is NativeHostUpdateResponse {
  return response.type === "NATIVE_HOST_UPDATE_RESULT";
}

function toNativeHostUpdateStoredError(
  error: string
): Extract<NativeHostUpdateStoredStatus, { ok: false }>["error"] {
  switch (error) {
    case "UPDATE_UNSUPPORTED_PLATFORM":
    case "UPDATE_CHECK_FAILED":
    case "UPDATE_NOT_AVAILABLE":
    case "UPDATE_DOWNLOAD_FAILED":
    case "UPDATE_CHECKSUM_FAILED":
    case "UPDATE_INSTALL_FAILED":
    case "UPDATE_RECONNECT_FAILED":
    case "INVALID_MESSAGE":
      return error;
    case "UNSUPPORTED_MESSAGE":
      return "NATIVE_HOST_UPDATE_REQUIRED";
    default:
      return "UNKNOWN_ERROR";
  }
}

function toNativeHostUpdateApplyError(
  error: string
): Extract<NativeHostUpdateApplyResponse, { ok: false }>["error"] {
  switch (error) {
    case "UPDATE_UNSUPPORTED_PLATFORM":
    case "UPDATE_CHECK_FAILED":
    case "UPDATE_NOT_AVAILABLE":
    case "UPDATE_DOWNLOAD_FAILED":
    case "UPDATE_CHECKSUM_FAILED":
    case "UPDATE_INSTALL_FAILED":
    case "UPDATE_RECONNECT_FAILED":
    case "INVALID_MESSAGE":
      return error;
    case "UNSUPPORTED_MESSAGE":
      return "NATIVE_HOST_UPDATE_REQUIRED";
    default:
      return "UNKNOWN_ERROR";
  }
}

function isNativeHostUpdateErrorCode(
  error: string
): error is NativeHostUpdateErrorCode {
  return (
    error === "UPDATE_UNSUPPORTED_PLATFORM" ||
    error === "UPDATE_CHECK_FAILED" ||
    error === "UPDATE_NOT_AVAILABLE" ||
    error === "UPDATE_DOWNLOAD_FAILED" ||
    error === "UPDATE_CHECKSUM_FAILED" ||
    error === "UPDATE_INSTALL_FAILED" ||
    error === "UPDATE_RECONNECT_FAILED"
  );
}

export async function checkNativeHostUpdateStatus(
  requestId: string,
  previousStatus?: NativeHostUpdateStoredStatus
): Promise<NativeHostUpdateStoredStatus> {
  const checkedAt = Date.now();
  const request: NativeRequest = {
    type: "NATIVE_HOST_UPDATE_STATUS",
    requestId
  };

  try {
    const response = await sendStatusCheckMessageWithRetry(
      request,
      NATIVE_HOST_UPDATE_STATUS_TIMEOUT_MS
    );

    if (
      response &&
      isNativeHostUpdateStatusResult(response) &&
      response.requestId === requestId &&
      response.ok
    ) {
      return {
        ...createNativeHostUpdateMetadata({ checkedAt, previousStatus }),
        ok: true,
        installedVersion: response.installedVersion,
        latestVersion: response.latestVersion,
        latestTag: response.latestTag,
        updateAvailable: response.updateAvailable,
        releaseUrl: response.releaseUrl
      };
    }

    if (
      response &&
      isNativeHostUpdateStatusResult(response) &&
      response.requestId === requestId &&
      !response.ok
    ) {
      if (response.error === "UNSUPPORTED_MESSAGE") {
        return {
          ...createNativeHostUpdateMetadata({
            checkedAt,
            previousStatus,
            error: "NATIVE_HOST_UPDATE_REQUIRED"
          }),
          ok: false,
          error: "NATIVE_HOST_UPDATE_REQUIRED",
          message:
            "One manual native host update is required before in-app updates are available.",
          retryable: false,
          manualUpdateRequired: true
        };
      }

      if (response.error === "INVALID_MESSAGE") {
        return {
          ...createNativeHostUpdateMetadata({
            checkedAt,
            previousStatus,
            error: "INVALID_MESSAGE"
          }),
          ok: false,
          error: "INVALID_MESSAGE",
          message: response.message || "Native host update status request was invalid.",
          retryable: false
        };
      }

      const error = toNativeHostUpdateStoredError(response.error);
      return {
        ...createNativeHostUpdateMetadata({ checkedAt, previousStatus, error }),
        ok: false,
        error,
        message: response.message,
        retryable: response.retryable
      };
    }

    if (
      response?.type === "ERROR" &&
      response.requestId === requestId &&
      response.error === "UNSUPPORTED_MESSAGE"
    ) {
      return {
        ...createNativeHostUpdateMetadata({
          checkedAt,
          previousStatus,
          error: "NATIVE_HOST_UPDATE_REQUIRED"
        }),
        ok: false,
        error: "NATIVE_HOST_UPDATE_REQUIRED",
        message:
          "One manual native host update is required before in-app updates are available.",
        retryable: false,
        manualUpdateRequired: true
      };
    }

    if (
      response?.type === "ERROR" &&
      response.requestId === requestId &&
      response.error === "INVALID_MESSAGE"
    ) {
      return {
        ...createNativeHostUpdateMetadata({
          checkedAt,
          previousStatus,
          error: "INVALID_MESSAGE"
        }),
        ok: false,
        error: "INVALID_MESSAGE",
        message: response.message || "Native host update status request was invalid.",
        retryable: false
      };
    }

    if (!response) {
      return {
        ...createNativeHostUpdateMetadata({
          checkedAt,
          previousStatus,
          error: "NATIVE_HOST_UNAVAILABLE"
        }),
        ok: false,
        error: "NATIVE_HOST_UNAVAILABLE",
        message: "Native host did not respond.",
        retryable: true
      };
    }

    return {
      ...createNativeHostUpdateMetadata({
        checkedAt,
        previousStatus,
        error: "UNKNOWN_ERROR"
      }),
      ok: false,
      error: "UNKNOWN_ERROR",
      message: "Native host returned an invalid update status response.",
      retryable: true
    };
  } catch (error) {
    return {
      ...createNativeHostUpdateMetadata({
        checkedAt,
        previousStatus,
        error: "NATIVE_HOST_UNAVAILABLE"
      }),
      ok: false,
      error: "NATIVE_HOST_UNAVAILABLE",
      message: error instanceof Error ? error.message : "Native host unavailable.",
      retryable: true
    };
  }
}

export async function updateNativeHost(
  requestId: string,
  targetTag: string,
  targetVersion: string
): Promise<NativeHostUpdateApplyStatus> {
  const request: NativeRequest = {
    type: "NATIVE_HOST_UPDATE",
    requestId,
    targetTag,
    targetVersion
  };

  try {
    const response = await sendNativeHostMessage(
      request,
      NATIVE_HOST_UPDATE_TIMEOUT_MS
    );

    if (
      response &&
      isNativeHostUpdateResult(response) &&
      response.requestId === requestId &&
      response.ok
    ) {
      return {
        ok: true,
        previousVersion: response.previousVersion,
        installedVersion: response.installedVersion,
        installedPath: response.installedPath
      };
    }

    if (
      response &&
      isNativeHostUpdateResult(response) &&
      response.requestId === requestId &&
      !response.ok
    ) {
      if (response.error === "UNSUPPORTED_MESSAGE") {
        return {
          ok: false,
          error: "NATIVE_HOST_UPDATE_REQUIRED",
          message:
            "One manual native host update is required before in-app updates are available.",
          retryable: false
        };
      }

      if (response.error === "INVALID_MESSAGE") {
        return {
          ok: false,
          error: "INVALID_MESSAGE",
          message: response.message || "Native host update request was invalid.",
          retryable: false
        };
      }

      return {
        ok: false,
        error: isNativeHostUpdateErrorCode(response.error)
          ? response.error
          : toNativeHostUpdateApplyError(response.error),
        message: response.message,
        retryable: response.retryable
      };
    }

    if (
      response?.type === "ERROR" &&
      response.requestId === requestId &&
      response.error === "UNSUPPORTED_MESSAGE"
    ) {
      return {
        ok: false,
        error: "NATIVE_HOST_UPDATE_REQUIRED",
        message:
          "One manual native host update is required before in-app updates are available.",
        retryable: false
      };
    }

    if (
      response?.type === "ERROR" &&
      response.requestId === requestId &&
      response.error === "INVALID_MESSAGE"
    ) {
      return {
        ok: false,
        error: "INVALID_MESSAGE",
        message: response.message || "Native host update request was invalid.",
        retryable: false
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
      message: "Native host returned an invalid update response.",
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
