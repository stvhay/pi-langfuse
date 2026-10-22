import { type GetMediaUploadUrlRequest, type GetMediaUploadUrlResponse, type PatchMediaBody } from "@langfuse/core";
interface RequestOptions {
    abortSignal?: AbortSignal;
    timeoutInSeconds?: number;
    maxRetries?: number;
}
export interface MediaApiClient {
    media: {
        getUploadUrl(body: GetMediaUploadUrlRequest, options?: RequestOptions): PromiseLike<GetMediaUploadUrlResponse>;
        patch(id: string, body: PatchMediaBody, options?: RequestOptions): PromiseLike<void>;
    };
}
/** Narrow adapter for the two media endpoints. The v6 core fetcher's timeout
 * is not cleared when fetch rejects; owning this request scope permits natural
 * process exit after cancellation, including while response bodies stall.
 * Retry policy stays in media-retry.ts, outside this one-attempt transport.
 */
export declare function createMediaApi(config: {
    baseUrl: string;
    publicKey?: string;
    secretKey?: string;
    additionalHeaders?: Record<string, string>;
}): MediaApiClient;
export {};
