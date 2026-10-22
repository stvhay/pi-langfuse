import { Logger } from "@langfuse/core";
import { ReadableSpan } from "@opentelemetry/sdk-trace";
import type { MediaApiClient } from "./media-api.js";
export declare class MediaService {
    private pendingMediaUploads;
    private apiClient;
    private signal?;
    constructor(params: {
        apiClient: MediaApiClient;
        signal?: AbortSignal;
    });
    get logger(): Logger;
    flush(): Promise<void>;
    process(span: ReadableSpan): Promise<void>;
    private replaceBytesMedia;
    private scheduleUpload;
    private handleUpload;
}
