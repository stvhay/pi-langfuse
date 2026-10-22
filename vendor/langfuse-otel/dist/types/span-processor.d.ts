import { Context } from "@opentelemetry/api";
import { Span, SpanExporter, ReadableSpan, SpanProcessor } from "@opentelemetry/sdk-trace";
/**
 * Function type for masking sensitive data in spans before export.
 *
 * Applied to the input and output of observations and traces, and to each
 * observation metadata value, one attribute at a time. Metadata keys are never
 * passed to the mask, so masked metadata keeps its keys. Trace metadata
 * propagated with `propagateAttributes` is not masked.
 *
 * Observation metadata values are passed decoded, e.g. the string `"prod"`,
 * the number `3` or an object, not their JSON encoding. The masked value is
 * JSON-encoded again before export; if it is `null` or `undefined`, the
 * metadata key is dropped.
 *
 * @param params - Object containing the data to be masked
 * @param params.data - The data that should be masked
 * @returns The masked data, or a promise resolving to it
 *
 * @example
 * ```typescript
 * const maskFunction: MaskFunction = async ({ data }) => {
 *   if (typeof data === 'string') {
 *     return data.replace(/password=\w+/g, 'password=***');
 *   }
 *   return data;
 * };
 * ```
 *
 * @public
 */
export type MaskFunction = (params: {
    data: any;
}) => any | Promise<any>;
/**
 * Function type for determining whether a span should be exported to Langfuse.
 * If provided, this is treated as a full override of the default filtering behavior.
 * Langfuse may call this predicate both when a span starts for app-root classification
 * and when the span ends for export filtering. Prefer side-effect-free predicates; the
 * start-time call sees only attributes available at span creation, and end-time fields
 * such as duration may not be populated yet.
 *
 * @param params - Object containing the span to evaluate
 * @param params.otelSpan - The OpenTelemetry span to evaluate
 * @returns `true` if the span should be exported, `false` otherwise
 *
 * @example
 * ```typescript
 * const shouldExportSpan: ShouldExportSpan = ({ otelSpan }) => {
 *   // Only export spans that took longer than 100ms
 *   return otelSpan.duration[0] * 1000 + otelSpan.duration[1] / 1000000 > 100;
 * };
 * ```
 *
 * @public
 */
export type ShouldExportSpan = (params: {
    otelSpan: ReadableSpan;
}) => boolean;
/**
 * Configuration parameters for the LangfuseSpanProcessor.
 *
 * @public
 */
export interface LangfuseSpanProcessorParams {
    /**
     * Custom OpenTelemetry span exporter. If not provided, a default OTLP exporter will be used.
     * Custom exporters bypass Langfuse's OTLP batch byte limit and must enforce
     * any transport-specific request limits themselves.
     */
    exporter?: SpanExporter;
    /**
     * Langfuse public API key. Can also be set via LANGFUSE_PUBLIC_KEY environment variable.
     */
    publicKey?: string;
    /**
     * Langfuse secret API key. Can also be set via LANGFUSE_SECRET_KEY environment variable.
     */
    secretKey?: string;
    /**
     * Langfuse instance base URL. Can also be set via LANGFUSE_BASE_URL environment variable.
     * @defaultValue "https://cloud.langfuse.com"
     */
    baseUrl?: string;
    /**
     * Number of spans to batch before flushing. Can also be set via LANGFUSE_FLUSH_AT environment variable.
     */
    flushAt?: number;
    /**
     * Flush interval in seconds. Can also be set via LANGFUSE_FLUSH_INTERVAL environment variable.
     */
    flushInterval?: number;
    /**
     * Function to mask sensitive data in spans before export.
     */
    mask?: MaskFunction;
    /**
     * Function to determine whether a span should be exported to Langfuse.
     * If not provided, a smart default filter is applied to export Langfuse spans,
     * spans with `gen_ai.` attributes, and spans from known LLM instrumentors.
     */
    shouldExportSpan?: ShouldExportSpan;
    /**
     * Whether media detection and upload should be attempted by the processor.
     * Can also be set via LANGFUSE_MEDIA_UPLOAD_ENABLED environment variable.
     *
     * Set to `false` to keep base64 media payloads unchanged on exported spans.
     *
     * @defaultValue true
     */
    mediaUploadEnabled?: boolean;
    /** Maintained port: cancel media allocation, upload, status and retry waits
     * when the owning runtime reaches its shutdown deadline. */
    mediaUploadSignal?: AbortSignal;
    /**
     * Environment identifier for the traces. Can also be set via LANGFUSE_TRACING_ENVIRONMENT environment variable.
     */
    environment?: string;
    /**
     * Release identifier for the traces. Can also be set via LANGFUSE_RELEASE environment variable.
     */
    release?: string;
    /**
     * Request timeout in seconds. Can also be set via LANGFUSE_TIMEOUT environment variable.
     * @defaultValue 5
     */
    timeout?: number;
    /**
     * Additional HTTP headers to include with requests.
     * Overrides default span export headers with the same name, such as
     * `x-langfuse-ingestion-version` (default `"4"`).
     */
    additionalHeaders?: Record<string, string>;
    /**
     * Compression for span export requests: `"gzip"` or `"none"`.
     * Can also be set via LANGFUSE_OTEL_COMPRESSION environment variable.
     * When unset, falls back to the OTEL_EXPORTER_OTLP_TRACES_COMPRESSION and
     * OTEL_EXPORTER_OTLP_COMPRESSION environment variables, then to `"gzip"`.
     * Set any of them to `"none"` to disable compression.
     *
     * Ignored when a custom `exporter` is provided. Only takes effect on Node.js and Bun;
     * browser and edge runtimes ignore it. Every Langfuse v4 server accepts gzip.
     *
     * @defaultValue "gzip"
     */
    compression?: "gzip" | "none";
    /**
     * Span export mode to use.
     *
     * - **batched**: Recommended for production environments with long-running processes.
     *   Spans are batched and exported in groups for optimal performance.
     * - **immediate**: Recommended for short-lived environments such as serverless functions.
     *   Spans are exported immediately to prevent data loss when the process terminates / is frozen.
     *
     * @defaultValue "batched"
     */
    exportMode?: "immediate" | "batched";
}
/**
 * OpenTelemetry span processor for sending spans to Langfuse.
 *
 * This processor extends the standard BatchSpanProcessor to provide:
 * - Automatic batching and flushing of spans to Langfuse
 * - Media content extraction and upload from base64 data URIs
 * - Data masking capabilities for sensitive information
 * - Conditional span export based on custom logic
 *   (or default smart filtering when no custom filter is provided)
 * - Environment and release tagging
 *
 * @example
 * ```typescript
 * import { NodeSDK } from '@opentelemetry/sdk-node';
 * import { LangfuseSpanProcessor } from '@langfuse/otel';
 *
 * const sdk = new NodeSDK({
 *   spanProcessors: [
 *     new LangfuseSpanProcessor({
 *       publicKey: 'pk_...',
 *       secretKey: 'sk_...',
 *       baseUrl: 'https://cloud.langfuse.com',
 *       environment: 'production',
 *       mask: ({ data }) => {
 *         // Metadata values reach the mask decoded, so data is not always a string
 *         return typeof data === 'string'
 *           ? data.replace(/api_key=\w+/g, 'api_key=***')
 *           : data;
 *       }
 *     })
 *   ]
 * });
 *
 * sdk.start();
 * ```
 *
 * @public
 */
export declare class LangfuseSpanProcessor implements SpanProcessor {
    private pendingEndedSpans;
    private publicKey?;
    private baseUrl?;
    private environment?;
    private release?;
    private mask?;
    private shouldExportSpan;
    private mediaUploadEnabled;
    private apiClient;
    private processor;
    private mediaService;
    private spanExportExpectationById;
    /**
     * Creates a new LangfuseSpanProcessor instance.
     *
     * @param params - Configuration parameters for the processor
     *
     * @example
     * ```typescript
     * const processor = new LangfuseSpanProcessor({
     *   publicKey: 'pk_...',
     *   secretKey: 'sk_...',
     *   environment: 'staging',
     *   flushAt: 10,
     *   flushInterval: 2,
     *   mask: ({ data }) => {
     *     // Custom masking logic
     *     return typeof data === 'string'
     *       ? data.replace(/secret_\w+/g, 'secret_***')
     *       : data;
     *   },
     *   shouldExportSpan: ({ otelSpan }) => {
     *     // Full override of default filtering:
     *     // export only spans from specific services
     *     return otelSpan.name.startsWith("my-service");
     *   }
     * });
     * ```
     */
    constructor(params?: LangfuseSpanProcessorParams);
    private get logger();
    /**
     * Called when a span is started. Adds environment, release, and propagated attributes to the span.
     *
     * @param span - The span that was started
     * @param parentContext - The parent context
     *
     * @override
     */
    onStart(span: Span, parentContext: Context): void;
    /**
     * Called when a span ends. Processes the span for export to Langfuse.
     *
     * This method:
     * 1. Checks if the span should be exported using shouldExportSpan
     *    (custom override or default smart filter)
     * 2. Applies data masking to sensitive attributes
     * 3. Handles media content extraction and upload
     * 4. Logs span details in debug mode
     * 5. Passes the span to the parent processor for export
     *
     * @param span - The span that ended
     *
     * @override
     */
    onEnd(span: ReadableSpan): void;
    /**
     * Forces an immediate flush of all pending spans and media uploads.
     *
     * @returns Promise that resolves when all pending operations are complete
     *
     * @override
     */
    forceFlush(): Promise<void>;
    /**
     * Gracefully shuts down the processor, ensuring all pending operations are completed.
     *
     * @returns Promise that resolves when shutdown is complete
     *
     * @override
     */
    shutdown(): Promise<void>;
    private processEndedSpan;
    private markAppRootCandidate;
    private isExpectedExportedAtStart;
    private applyMaskInPlace;
    /**
     * Observation metadata values are JSON-encoded (see
     * `serializeMetadataValue`). Decode the value, mask the decoded value and
     * JSON-encode the result again, so the mask never sees the encoding and the
     * attribute stays valid JSON. If the masked value is not written by
     * `serializeMetadataValue` (e.g. the mask returns null or undefined), the
     * attribute is removed, as if the metadata value had been null. A stored
     * `"null"` that the mask returns as null is kept.
     */
    private applyMaskToObservationMetadata;
    private applyMask;
}
