import type {
  NativeDebugLogClearResponse, NativeDebugLogContentResponse, NativeDebugLogInfoResponse,
  NativeDebugLogWriteResponse, NativeRequest, NativeResponse
} from "../shared/nativeProtocol";
import { normalizeDebugLogging, type StoredOptions } from "../shared/options";
import { sendNativeHostMessage } from "./nativeTransport";

type DebugLogError =
  | "NATIVE_HOST_UNAVAILABLE"
  | "DEBUG_LOG_ERROR"
  | "UNKNOWN_ERROR";

export type DebugLogInfoStatus =
  | {
      ok: true;
      logPath: string;
      exists: boolean;
      sizeBytes: number;
    }
  | {
      ok: false;
      error: DebugLogError;
      message: string;
      retryable: boolean;
    };

export type DebugLogClearStatus = DebugLogInfoStatus;

export type DebugLogContentStatus =
  | {
      ok: true;
      logPath: string;
      exists: boolean;
      sizeBytes: number;
      content: string;
      truncated: boolean;
    }
  | {
      ok: false;
      error: DebugLogError;
      message: string;
      retryable: boolean;
    };

export type DebugLogWriteStatus =
  | {
      ok: true;
      written: boolean;
    }
  | {
      ok: false;
      error: DebugLogError;
      message: string;
      retryable: boolean;
    };

function isDebugLogInfoResult(
  response: NativeResponse
): response is NativeDebugLogInfoResponse {
  return response.type === "DEBUG_LOG_INFO_RESULT";
}

function isDebugLogClearResult(
  response: NativeResponse
): response is NativeDebugLogClearResponse {
  return response.type === "DEBUG_LOG_CLEAR_RESULT";
}

function isDebugLogContentResult(
  response: NativeResponse
): response is NativeDebugLogContentResponse {
  return response.type === "DEBUG_LOG_CONTENT_RESULT";
}

function isDebugLogWriteResult(
  response: NativeResponse
): response is NativeDebugLogWriteResponse {
  return response.type === "DEBUG_LOG_WRITE_RESULT";
}

function toExtensionDebugLogError(error: string): DebugLogError {
  return error === "DEBUG_LOG_ERROR" ? "DEBUG_LOG_ERROR" : "UNKNOWN_ERROR";
}

export async function getDebugLogInfo(
  requestId: string
): Promise<DebugLogInfoStatus> {
  const request: NativeRequest = {
    type: "GET_DEBUG_LOG_INFO",
    requestId
  };

  try {
    const response = await sendNativeHostMessage(request);

    if (
      response &&
      isDebugLogInfoResult(response) &&
      response.requestId === requestId &&
      response.ok
    ) {
      return {
        ok: true,
        logPath: response.logPath,
        exists: response.exists,
        sizeBytes: response.sizeBytes
      };
    }

    if (
      response &&
      isDebugLogInfoResult(response) &&
      response.requestId === requestId &&
      !response.ok
    ) {
      return {
        ok: false,
        error: toExtensionDebugLogError(response.error),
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
      message: "Native host returned an invalid debug log info response.",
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

export async function clearDebugLog(
  requestId: string
): Promise<DebugLogClearStatus> {
  const request: NativeRequest = {
    type: "CLEAR_DEBUG_LOG",
    requestId
  };

  try {
    const response = await sendNativeHostMessage(request);

    if (
      response &&
      isDebugLogClearResult(response) &&
      response.requestId === requestId &&
      response.ok
    ) {
      return {
        ok: true,
        logPath: response.logPath,
        exists: response.exists,
        sizeBytes: response.sizeBytes
      };
    }

    if (
      response &&
      isDebugLogClearResult(response) &&
      response.requestId === requestId &&
      !response.ok
    ) {
      return {
        ok: false,
        error: toExtensionDebugLogError(response.error),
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
      message: "Native host returned an invalid debug log clear response.",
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

export async function getDebugLogContent(
  requestId: string,
  { maxBytes, maxLines }: { maxBytes?: number; maxLines?: number } = {}
): Promise<DebugLogContentStatus> {
  const request: NativeRequest = {
    type: "GET_DEBUG_LOG_CONTENT",
    requestId,
    maxBytes,
    maxLines
  };

  try {
    const response = await sendNativeHostMessage(request);

    if (
      response &&
      isDebugLogContentResult(response) &&
      response.requestId === requestId &&
      response.ok
    ) {
      return {
        ok: true,
        logPath: response.logPath,
        exists: response.exists,
        sizeBytes: response.sizeBytes,
        content: response.content,
        truncated: response.truncated
      };
    }

    if (
      response &&
      isDebugLogContentResult(response) &&
      response.requestId === requestId &&
      !response.ok
    ) {
      return {
        ok: false,
        error: toExtensionDebugLogError(response.error),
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
      message: "Native host returned an invalid debug log content response.",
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

export async function writeDebugLogEvent(
  requestId: string,
  event: string,
  fields: Record<string, string | number | boolean | null | undefined> = {}
): Promise<DebugLogWriteStatus> {
  const options = (await chrome.storage.local.get(
    "hoverTransPort"
  )) as StoredOptions;
  const debugLogging = normalizeDebugLogging(
    options.hoverTransPort?.debugLogging
  );

  if (!debugLogging) {
    return {
      ok: true,
      written: false
    };
  }

  const request: NativeRequest = {
    type: "WRITE_DEBUG_LOG",
    requestId,
    event,
    fields
  };

  try {
    const response = await sendNativeHostMessage(request);

    if (
      response &&
      isDebugLogWriteResult(response) &&
      response.requestId === requestId &&
      response.ok
    ) {
      return {
        ok: true,
        written: response.written
      };
    }

    if (
      response &&
      isDebugLogWriteResult(response) &&
      response.requestId === requestId &&
      !response.ok
    ) {
      return {
        ok: false,
        error: toExtensionDebugLogError(response.error),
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
      message: "Native host returned an invalid debug log write response.",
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
