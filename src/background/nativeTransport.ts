import { NATIVE_HOST_NAME, type NativeRequest, type NativeResponse } from "../shared/nativeProtocol";

const NATIVE_HOST_TIMEOUT_MS = 5000;
const STATUS_CHECK_MAX_ATTEMPTS = 3;
const STATUS_CHECK_INITIAL_RETRY_DELAY_MS = 300;
const STATUS_CHECK_BACKOFF_FACTOR = 3;

export function sendNativeHostMessage(
  request: NativeRequest,
  timeoutMs = NATIVE_HOST_TIMEOUT_MS
): Promise<NativeResponse | undefined> {
  return new Promise((resolve, reject) => {
    let settled = false;
    const timeout = setTimeout(() => {
      settled = true;
      resolve(undefined);
    }, timeoutMs);

    chrome.runtime.sendNativeMessage(NATIVE_HOST_NAME, request, (response) => {
      if (settled) {
        return;
      }

      settled = true;
      clearTimeout(timeout);

      if (chrome.runtime.lastError) {
        reject(
          new Error(
            chrome.runtime.lastError.message ?? "Native host unavailable."
          )
        );
        return;
      }

      resolve(response as NativeResponse | undefined);
    });
  });
}

function wait(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

function isRetryableStatusCheckFailure(error: unknown): boolean {
  if (!(error instanceof Error)) {
    return false;
  }

  const message = error.message.toLowerCase();

  return (
    message.includes("native host") ||
    message.includes("native messaging") ||
    message.includes("specified native messaging host") ||
    message.includes("host not found") ||
    message.includes("not found") ||
    message.includes("not reachable")
  );
}

export async function sendStatusCheckMessageWithRetry(
  request: NativeRequest,
  timeoutMs = NATIVE_HOST_TIMEOUT_MS
): Promise<NativeResponse | undefined> {
  let retryDelayMs = STATUS_CHECK_INITIAL_RETRY_DELAY_MS;

  for (let attempt = 1; attempt <= STATUS_CHECK_MAX_ATTEMPTS; attempt += 1) {
    try {
      const response = await sendNativeHostMessage(request, timeoutMs);

      if (response || attempt === STATUS_CHECK_MAX_ATTEMPTS) {
        return response;
      }
    } catch (error) {
      if (
        attempt === STATUS_CHECK_MAX_ATTEMPTS ||
        !isRetryableStatusCheckFailure(error)
      ) {
        throw error;
      }
    }

    await wait(retryDelayMs);
    retryDelayMs *= STATUS_CHECK_BACKOFF_FACTOR;
  }

  return undefined;
}
