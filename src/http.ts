import { debug } from "@actions/core";
import { sanitizeText, sanitizeUrl } from "./security.js";

export const DEFAULT_API_TIMEOUT_MS = 30_000;
export const DEFAULT_PART_UPLOAD_TIMEOUT_MS = 300_000;
export const DEFAULT_MAX_RETRIES = 3;
export const DEFAULT_RETRY_BASE_DELAY_MS = 500;
export const DEFAULT_RETRY_MAX_DELAY_MS = 30_000;

export type RetryMode = "idempotent" | "rate-limit-only";

export interface HttpRetryOptions {
  timeoutMs?: number;
  maxRetries?: number;
  baseDelayMs?: number;
  maxDelayMs?: number;
  retryMode: RetryMode;
  secrets?: readonly string[];
  sleep?: (ms: number) => Promise<void>;
  label: string;
}

export function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Parses an HTTP `Retry-After` header (delta-seconds or HTTP-date) into milliseconds,
 * clamped to `[0, maxDelayMs]`. Returns `undefined` if absent or unparseable.
 */
export function parseRetryAfterMs(
  headerValue: string | null,
  maxDelayMs = DEFAULT_RETRY_MAX_DELAY_MS,
  nowMs = Date.now(),
): number | undefined {
  if (!headerValue) {
    return undefined;
  }

  const trimmed = headerValue.trim();
  if (/^\d+$/.test(trimmed)) {
    const seconds = Number(trimmed);
    if (Number.isFinite(seconds) && seconds >= 0) {
      return Math.min(seconds * 1000, maxDelayMs);
    }
  }

  const parsedDate = Date.parse(trimmed);
  if (!Number.isNaN(parsedDate)) {
    return Math.min(Math.max(parsedDate - nowMs, 0), maxDelayMs);
  }

  return undefined;
}

function isRetryableStatus(status: number, retryMode: RetryMode): boolean {
  if (retryMode === "rate-limit-only") {
    return status === 429 || status === 503;
  }
  return status === 429 || status === 500 || status === 502 || status === 503 || status === 504;
}

function isAbortError(err: unknown): boolean {
  if (!(err instanceof Error)) {
    return false;
  }
  return err.name === "AbortError" || err.name === "TimeoutError";
}

function computeBackoffMs(attempt: number, baseDelayMs: number, maxDelayMs: number): number {
  return Math.min(baseDelayMs * Math.pow(2, attempt), maxDelayMs);
}

/**
 * Executes `fetch` with an explicit `AbortController` timeout and controlled retries for transient failures.
 * Always cleans up timers and cancels discarded response bodies before retrying.
 */
export async function fetchWithRetry(url: string, init: RequestInit, options: HttpRetryOptions): Promise<Response> {
  const timeoutMs = options.timeoutMs ?? DEFAULT_API_TIMEOUT_MS;
  const maxRetries = options.maxRetries ?? DEFAULT_MAX_RETRIES;
  const baseDelayMs = options.baseDelayMs ?? DEFAULT_RETRY_BASE_DELAY_MS;
  const maxDelayMs = options.maxDelayMs ?? DEFAULT_RETRY_MAX_DELAY_MS;
  const sleep = options.sleep ?? defaultSleep;
  const secrets = options.secrets ?? [];
  const safeUrl = sanitizeUrl(url);

  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    const controller = new AbortController();
    let timedOut = false;
    let timer: ReturnType<typeof setTimeout> | undefined;

    const clearAttemptTimer = (): void => {
      if (timer !== undefined) {
        clearTimeout(timer);
        timer = undefined;
      }
    };

    try {
      const timeoutPromise = new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => {
          timedOut = true;
          controller.abort();
          reject(new Error(`Request timed out after ${timeoutMs}ms`));
        }, timeoutMs);
      });

      const fetchPromise = fetch(url, {
        ...init,
        signal: controller.signal,
      });
      // Prevent unhandled rejection if timeoutPromise rejects before fetch settles
      fetchPromise.catch(() => undefined);

      const response = await Promise.race([fetchPromise, timeoutPromise]);
      clearAttemptTimer();

      if (!response.ok && isRetryableStatus(response.status, options.retryMode) && attempt < maxRetries) {
        const retryAfterMs = parseRetryAfterMs(response.headers.get("Retry-After"), maxDelayMs);
        const delayMs = retryAfterMs ?? computeBackoffMs(attempt, baseDelayMs, maxDelayMs);
        debug(
          `${options.label} (${safeUrl}) returned HTTP ${response.status}; retrying attempt ${attempt + 1}/${maxRetries} in ${delayMs}ms`,
        );
        try {
          await response.body?.cancel();
        } catch {
          // Ignore body cancel failures on retry
        }
        await sleep(delayMs);
        continue;
      }

      return response;
    } catch (err) {
      const aborted = timedOut || isAbortError(err);
      const errorDetail = aborted
        ? `Request timed out after ${timeoutMs}ms`
        : sanitizeText(err instanceof Error ? err.message : String(err), secrets);

      clearAttemptTimer();
      if (options.retryMode === "idempotent" && attempt < maxRetries) {
        const delayMs = computeBackoffMs(attempt, baseDelayMs, maxDelayMs);
        debug(
          `${options.label} (${safeUrl}) failed (${errorDetail}); retrying attempt ${attempt + 1}/${maxRetries} in ${delayMs}ms`,
        );
        await sleep(delayMs);
        continue;
      }

      throw new Error(`${options.label} failed: ${errorDetail}`);
    } finally {
      clearAttemptTimer();
    }
  }

  throw new Error(`${options.label} failed after ${maxRetries + 1} attempts`);
}

/**
 * Safely reads, summarizes, and sanitizes an error response body (JSON or plain text / HTML).
 */
export async function readErrorBody(response: Response, secrets: readonly string[] = []): Promise<string> {
  let rawText = "";
  try {
    rawText = await response.text();
  } catch (err) {
    return `[unable to read response body: ${sanitizeText(err instanceof Error ? err.message : String(err), secrets)}]`;
  }

  const trimmed = rawText.trim();
  if (!trimmed) {
    return response.statusText || "(empty response body)";
  }

  try {
    const parsed: unknown = JSON.parse(trimmed);
    if (typeof parsed === "object" && parsed !== null) {
      const record = parsed as Record<string, unknown>;
      const message = record["message"] ?? record["error"] ?? record["detail"];
      if (typeof message === "string" && message.trim()) {
        return sanitizeText(message.trim(), secrets);
      }
    }
  } catch {
    // Non-JSON body (e.g. proxy HTML or plain text); fall through to sanitized text
  }

  return sanitizeText(trimmed, secrets);
}

/**
 * Reads and validates a JSON response body using a runtime type guard (no unchecked casts).
 */
export async function parseJsonResponse<T>(
  response: Response,
  validator: (value: unknown) => value is T,
  label: string,
  secrets: readonly string[] = [],
): Promise<T> {
  let rawText = "";
  try {
    rawText = await response.text();
  } catch (err) {
    throw new Error(
      `${label}: failed to read response body (HTTP ${response.status}): ${sanitizeText(
        err instanceof Error ? err.message : String(err),
        secrets,
      )}`,
    );
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText);
  } catch {
    throw new Error(
      `${label}: invalid JSON response (HTTP ${response.status}): ${sanitizeText(rawText, secrets, 256)}`,
    );
  }

  if (!validator(parsed)) {
    throw new Error(`${label}: unexpected response payload shape (HTTP ${response.status})`);
  }

  return parsed;
}
