// Retry-delay policy adapted from Langfuse v6.0.1
// packages/core/src/api/core/fetcher/requestWithRetries.ts (MIT; see LICENSE).
import type { LangfuseAPIError } from "@langfuse/core";

export function cancellableDelay(ms: number, signal?: AbortSignal): Promise<void> {
  signal?.throwIfAborted();
  return new Promise((resolve, reject) => {
    const cancel = () => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", cancel);
      reject(signal?.reason);
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", cancel);
      resolve();
    }, ms);
    signal?.addEventListener("abort", cancel, { once: true });
    if (signal?.aborted) cancel();
  });
}

function retryDelay(headers: Headers | undefined, attempt: number): number {
  const retryAfter = headers?.get("Retry-After");
  if (retryAfter) {
    const seconds = Number.parseInt(retryAfter, 10);
    if (!Number.isNaN(seconds) && seconds > 0) return Math.min(seconds * 1000, 60_000);
    const delay = new Date(retryAfter).getTime() - Date.now();
    if (delay > 0) return Math.min(delay, 60_000);
  }
  const reset = headers?.get("X-RateLimit-Reset");
  if (reset) {
    const delay = Number.parseInt(reset, 10) * 1000 - Date.now();
    if (delay > 0) return Math.min(delay, 60_000) * (1 + Math.random() * 0.2);
  }
  return Math.min(1000 * 2 ** attempt, 60_000) * (1 + (Math.random() - 0.5) * 0.2);
}

/** Preserve the core client's two HTTP retries, but make its backoff abortable.
 * Each underlying call must set maxRetries: 0 and carry this same abortSignal.
 */
export async function mediaApiRequest<T>(request: () => PromiseLike<T>, signal?: AbortSignal): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    signal?.throwIfAborted();
    try { return await request(); }
    catch (error) {
      signal?.throwIfAborted();
      const failure = error as LangfuseAPIError | undefined;
      const status = failure?.statusCode;
      if (attempt >= 2 || typeof status !== "number" || !([408, 429].includes(status) || status >= 500)) throw error;
      await cancellableDelay(retryDelay(failure?.rawResponse?.headers, attempt), signal);
    }
  }
}
