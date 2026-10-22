export declare function cancellableDelay(ms: number, signal?: AbortSignal): Promise<void>;
/** Preserve the core client's two HTTP retries, but make its backoff abortable.
 * Each underlying call must set maxRetries: 0 and carry this same abortSignal.
 */
export declare function mediaApiRequest<T>(request: () => PromiseLike<T>, signal?: AbortSignal): Promise<T>;
