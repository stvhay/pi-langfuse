import type { ReadableSpan, SpanExporter } from "@opentelemetry/sdk-trace";
export declare const DEFAULT_MAX_BATCH_SIZE_BYTES: number;
export declare function getBatchSizeLowerBoundBytes(spans: ReadableSpan[]): number;
export declare function resolveMaxBatchSizeBytes(rawValue: string | undefined): number;
export declare function resolveMaxBatchSizeBytesFromEnvironment(): number;
export declare class SizeLimitedSpanExporter implements SpanExporter {
    private readonly delegate;
    private readonly maxBatchSizeBytes;
    constructor(params: {
        delegate: SpanExporter;
        maxBatchSizeBytes: number;
    });
    export(spans: ReadableSpan[], resultCallback: Parameters<SpanExporter["export"]>[1]): void;
    forceFlush(): Promise<void>;
    shutdown(): Promise<void>;
}
