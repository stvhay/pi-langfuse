import { Logger, LangfuseMedia } from "@langfuse/core";
import type { MediaApiClient } from "./media-api.js";
/**
 * Parameters for {@link uploadMedia}.
 *
 * @internal
 */
export type UploadMediaParams = {
    /** The API client used to request the upload URL and report completion. */
    apiClient: MediaApiClient;
    /** The media to upload. */
    media: LangfuseMedia;
    /**
     * The trace the media belongs to. Omit for media that is not associated with
     * a trace (e.g. dataset item media).
     */
    traceId?: string;
    /** The observation the media belongs to, if any. */
    observationId?: string;
    /**
     * The dataset the media belongs to. Set together with {@link datasetItemId}
     * for dataset item media (instead of a trace context).
     */
    datasetId?: string;
    /** The dataset item the media belongs to (need not exist yet). */
    datasetItemId?: string;
    /**
     * The item field the media is associated with — `input`/`output`/`metadata`
     * for a trace, or `input`/`expectedOutput`/`metadata` for a dataset item.
     */
    field: string;
    /** Logger to use. Defaults to the global logger. */
    logger?: Logger;
    /** Maximum number of upload retries on transient failures. Defaults to 3. */
    maxRetries?: number;
    /** Base delay in milliseconds for exponential backoff. Defaults to 1000. */
    baseDelay?: number;
    /** Owning runtime's cancellation signal; never retries after cancellation. */
    signal?: AbortSignal;
};
/**
 * Uploads a {@link LangfuseMedia} to Langfuse.
 *
 * Requests a presigned upload URL, uploads the content with exponential-backoff
 * retries, and reports completion. The media may be associated with a trace /
 * observation (pass {@link UploadMediaParams.traceId}) or stand alone (e.g.
 * dataset item media), in which case the trace context is omitted.
 *
 * If the media has already been uploaded (server returns no upload URL), this
 * resolves without re-uploading.
 *
 * @throws {Error} If required media fields are missing or the upload fails after
 *   all retries.
 * @internal
 */
export declare function uploadMedia(params: UploadMediaParams): Promise<void>;
