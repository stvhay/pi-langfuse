// src/span-processor.ts
import {
  LogLevel,
  getGlobalLogger as getGlobalLogger4,
  LANGFUSE_SDK_VERSION as LANGFUSE_SDK_VERSION2,
  LangfuseOtelSpanAttributes as LangfuseOtelSpanAttributes2,
  getEnv as getEnv2,
  base64Encode,
  getLangfuseTraceIdFromBaggage,
  getPropagatedAttributesFromContext,
  serializeMetadataValue
} from "@langfuse/core";
import { hrTimeToMilliseconds } from "@opentelemetry/core";
import { OTLPTraceExporter } from "@opentelemetry/exporter-trace-otlp-http";
import { CompressionAlgorithm } from "@opentelemetry/otlp-exporter-base";
import {
  BatchSpanProcessor,
  SimpleSpanProcessor
} from "@opentelemetry/sdk-trace";

// src/headers.ts
function withDefaultHeaders(defaults, overrides = {}) {
  const overridden = new Set(
    Object.keys(overrides).map((name) => name.toLowerCase())
  );
  return {
    ...Object.fromEntries(
      Object.entries(defaults).filter(
        ([name]) => !overridden.has(name.toLowerCase())
      )
    ),
    ...overrides
  };
}

// src/MediaService.ts
import {
  LangfuseMedia as LangfuseMedia2,
  LangfuseOtelSpanAttributes,
  base64ToBytes,
  getGlobalLogger as getGlobalLogger2
} from "@langfuse/core";

// src/mediaUpload.ts
import { getGlobalLogger } from "@langfuse/core";

// src/media-retry.ts
function cancellableDelay(ms, signal) {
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
function retryDelay(headers, attempt) {
  const retryAfter = headers?.get("Retry-After");
  if (retryAfter) {
    const seconds = Number.parseInt(retryAfter, 10);
    if (!Number.isNaN(seconds) && seconds > 0) return Math.min(seconds * 1e3, 6e4);
    const delay = new Date(retryAfter).getTime() - Date.now();
    if (delay > 0) return Math.min(delay, 6e4);
  }
  const reset = headers?.get("X-RateLimit-Reset");
  if (reset) {
    const delay = Number.parseInt(reset, 10) * 1e3 - Date.now();
    if (delay > 0) return Math.min(delay, 6e4) * (1 + Math.random() * 0.2);
  }
  return Math.min(1e3 * 2 ** attempt, 6e4) * (1 + (Math.random() - 0.5) * 0.2);
}
async function mediaApiRequest(request, signal) {
  for (let attempt = 0; ; attempt++) {
    signal?.throwIfAborted();
    try {
      return await request();
    } catch (error) {
      signal?.throwIfAborted();
      const failure = error;
      const status = failure?.statusCode;
      if (attempt >= 2 || typeof status !== "number" || !([408, 429].includes(status) || status >= 500)) throw error;
      await cancellableDelay(retryDelay(failure?.rawResponse?.headers, attempt), signal);
    }
  }
}

// src/mediaUpload.ts
async function uploadMedia(params) {
  const {
    apiClient,
    media,
    traceId,
    observationId,
    datasetId,
    datasetItemId,
    field,
    maxRetries = 3,
    baseDelay = 1e3,
    signal
  } = params;
  signal?.throwIfAborted();
  const logger = params.logger ?? getGlobalLogger();
  const contentSha256Hash = await media.getSha256Hash();
  const contentLength = media.contentLength;
  const contentType = media._contentType;
  const contentBytes = media._contentBytes;
  if (!contentLength || !contentType || !contentSha256Hash || !contentBytes) {
    throw new Error("Cannot upload media: media content is incomplete.");
  }
  const { uploadUrl, mediaId } = await mediaApiRequest(() => apiClient.media.getUploadUrl({
    contentLength,
    traceId,
    observationId,
    datasetId,
    datasetItemId,
    field,
    contentType,
    sha256Hash: contentSha256Hash
  }, { abortSignal: signal, maxRetries: 0 }), signal);
  if (!uploadUrl) {
    logger.debug(
      `Media status: Media with ID ${mediaId} already uploaded. Skipping duplicate upload.`
    );
    return;
  }
  const clientSideMediaId = await media.getId();
  if (clientSideMediaId !== mediaId) {
    throw new Error(
      `Media integrity error: Media ID mismatch between SDK (${clientSideMediaId}) and Server (${mediaId}). Upload cancelled.`
    );
  }
  logger.debug(`Uploading media ${mediaId}...`);
  const startTime = Date.now();
  const uploadResponse = await uploadWithBackoff({
    uploadUrl,
    contentBytes,
    contentType,
    contentSha256Hash,
    maxRetries,
    baseDelay,
    signal
  });
  if (!uploadResponse) {
    throw new Error("Media upload process failed");
  }
  const uploadSucceeded = uploadResponse.status === 200 || uploadResponse.status === 201;
  signal?.throwIfAborted();
  const statusUpdate = {
    uploadedAt: (/* @__PURE__ */ new Date()).toISOString(),
    uploadHttpStatus: uploadResponse.status,
    uploadHttpError: await uploadResponse.text(),
    uploadTimeMs: Date.now() - startTime
  };
  await mediaApiRequest(() => apiClient.media.patch(
    mediaId,
    statusUpdate,
    { abortSignal: signal, maxRetries: 0 }
  ), signal);
  logger.debug(`Media upload status reported for ${mediaId}`);
  if (!uploadSucceeded) {
    throw new Error(
      `Media upload failed with HTTP ${uploadResponse.status} after ${maxRetries} retries.`
    );
  }
}
async function uploadWithBackoff(params) {
  const {
    uploadUrl,
    contentType,
    contentSha256Hash,
    contentBytes,
    maxRetries,
    baseDelay,
    signal
  } = params;
  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    signal?.throwIfAborted();
    try {
      let parsedHostname;
      try {
        parsedHostname = new URL(uploadUrl).hostname;
      } catch {
        parsedHostname = "";
      }
      const isSelfHostedGcsBucket = parsedHostname === "storage.googleapis.com" || parsedHostname.endsWith(".storage.googleapis.com");
      const headers = isSelfHostedGcsBucket ? { "Content-Type": contentType } : {
        "Content-Type": contentType,
        "x-amz-checksum-sha256": contentSha256Hash,
        "x-ms-blob-type": "BlockBlob"
      };
      const uploadResponse = await fetch(uploadUrl, {
        method: "PUT",
        // Recent fetch typings narrow BodyInit to an ArrayBuffer-backed view,
        // while Uint8Array now defaults to Uint8Array<ArrayBufferLike>. The
        // media bytes are always ArrayBuffer-backed, so assert the narrower type.
        body: contentBytes,
        headers,
        signal
      });
      if (attempt < maxRetries && uploadResponse.status !== 200 && uploadResponse.status !== 201) {
        await uploadResponse.body?.cancel();
        throw new Error(`Upload failed with status ${uploadResponse.status}`);
      }
      return uploadResponse;
    } catch (e) {
      signal?.throwIfAborted();
      if (attempt === maxRetries) {
        throw e;
      }
      const delay = baseDelay * Math.pow(2, attempt);
      const jitter = Math.random() * 1e3;
      await cancellableDelay(delay + jitter, signal);
    }
  }
  return void 0;
}

// src/MediaService.ts
var MediaService = class {
  pendingMediaUploads = /* @__PURE__ */ new Set();
  apiClient;
  signal;
  constructor(params) {
    this.apiClient = params.apiClient;
    this.signal = params.signal;
  }
  get logger() {
    return getGlobalLogger2();
  }
  async flush() {
    await Promise.all(Array.from(this.pendingMediaUploads));
  }
  async process(span) {
    const mediaAttributes = [
      LangfuseOtelSpanAttributes.OBSERVATION_INPUT,
      LangfuseOtelSpanAttributes.TRACE_INPUT,
      LangfuseOtelSpanAttributes.OBSERVATION_OUTPUT,
      LangfuseOtelSpanAttributes.TRACE_OUTPUT,
      LangfuseOtelSpanAttributes.OBSERVATION_METADATA,
      LangfuseOtelSpanAttributes.TRACE_METADATA
    ];
    for (const mediaAttribute of mediaAttributes) {
      const mediaRelevantAttributeKeys = Object.keys(span.attributes).filter(
        (attributeName) => attributeName.startsWith(mediaAttribute)
      );
      for (const key of mediaRelevantAttributeKeys) {
        const value = span.attributes[key];
        if (typeof value !== "string") {
          this.logger.warn(
            `Span attribute ${mediaAttribute} is not a stringified object. Skipping media handling.`
          );
          continue;
        }
        let mediaReplacedValue = value;
        const regex = /data:[^;]+;base64,[A-Za-z0-9+/]+=*/g;
        const foundMedia = [...new Set(value.match(regex) ?? [])];
        if (foundMedia.length === 0) continue;
        for (const mediaDataUri of foundMedia) {
          const media = new LangfuseMedia2({
            base64DataUri: mediaDataUri,
            source: "base64_data_uri"
          });
          const langfuseMediaTag = await media.getTag();
          if (!langfuseMediaTag) {
            this.logger.warn(
              "Failed to create Langfuse media tag. Skipping media item."
            );
            continue;
          }
          this.scheduleUpload({
            span,
            media,
            field: mediaAttribute.includes("input") ? "input" : mediaAttribute.includes("output") ? "output" : "metadata"
            // todo: make more robust
          });
          mediaReplacedValue = mediaReplacedValue.replaceAll(
            mediaDataUri,
            langfuseMediaTag
          );
        }
        span.attributes[key] = mediaReplacedValue;
      }
    }
    if (["ai", "gen_ai"].includes(span.instrumentationScope.name)) {
      const aiSDKMediaAttributes = ["ai.prompt.messages", "ai.prompt"];
      for (const mediaAttribute of aiSDKMediaAttributes) {
        const value = span.attributes[mediaAttribute];
        if (!value || typeof value !== "string") {
          continue;
        }
        let mediaReplacedValue = value;
        try {
          const parsed = JSON.parse(value);
          if (Array.isArray(parsed)) {
            for (const message of parsed) {
              if (Array.isArray(message["content"])) {
                const contentParts = message["content"];
                for (const part of contentParts) {
                  if (part["type"] === "file") {
                    let base64Content = null;
                    const mediaType = part["mediaType"];
                    if (typeof part["data"] === "string" && !part["data"].startsWith("http")) {
                      base64Content = part["data"];
                    }
                    if (typeof part["image"] === "string" && !part["image"].startsWith("http")) {
                      base64Content = part["image"];
                    }
                    if (!base64Content || typeof mediaType !== "string") {
                      continue;
                    }
                    mediaReplacedValue = await this.replaceBytesMedia({
                      span,
                      mediaReplacedValue,
                      base64Content,
                      contentType: mediaType,
                      field: "input"
                    });
                  }
                }
              }
            }
          }
          span.attributes[mediaAttribute] = mediaReplacedValue;
        } catch (err) {
          this.logger.warn(
            `Failed to handle media for AI SDK attribute ${mediaAttribute} for span ${span.spanContext().spanId}`,
            err
          );
        }
      }
      const aiSDKV7MediaAttributes = [
        { attribute: "gen_ai.input.messages", field: "input" },
        { attribute: "gen_ai.output.messages", field: "output" }
      ];
      for (const { attribute, field } of aiSDKV7MediaAttributes) {
        const value = span.attributes[attribute];
        if (!value || typeof value !== "string") {
          continue;
        }
        let mediaReplacedValue = value;
        try {
          const parsed = JSON.parse(value);
          if (Array.isArray(parsed)) {
            for (const message of parsed) {
              if (!Array.isArray(message["parts"])) {
                continue;
              }
              for (const part of message["parts"]) {
                const content = part["content"];
                const mediaType = part["mime_type"];
                if (part["type"] !== "blob" || typeof content !== "string" || !content || typeof mediaType !== "string" || content.startsWith("http")) {
                  continue;
                }
                const normalizedContent = normalizeBase64Content(content);
                if (!normalizedContent) {
                  continue;
                }
                mediaReplacedValue = await this.replaceBytesMedia({
                  span,
                  mediaReplacedValue,
                  base64Content: normalizedContent.base64Content,
                  contentToReplace: content,
                  contentType: mediaType,
                  field
                });
              }
            }
          }
          span.attributes[attribute] = mediaReplacedValue;
        } catch (err) {
          this.logger.warn(
            `Failed to handle media for AI SDK v7 attribute ${attribute} for span ${span.spanContext().spanId}`,
            err
          );
        }
      }
    }
  }
  async replaceBytesMedia(params) {
    const media = new LangfuseMedia2({
      contentType: params.contentType,
      contentBytes: base64ToBytes(params.base64Content),
      source: "bytes"
    });
    const langfuseMediaTag = await media.getTag();
    if (!langfuseMediaTag) {
      this.logger.warn(
        "Failed to create Langfuse media tag. Skipping media item."
      );
      return params.mediaReplacedValue;
    }
    this.scheduleUpload({
      span: params.span,
      media,
      field: params.field
    });
    return params.mediaReplacedValue.replaceAll(
      params.contentToReplace ?? params.base64Content,
      langfuseMediaTag
    );
  }
  scheduleUpload(params) {
    const { span, field, media } = params;
    const uploadPromise = this.handleUpload({
      media,
      traceId: span.spanContext().traceId,
      observationId: span.spanContext().spanId,
      field
    }).catch((err) => {
      this.logger.error("Media upload failed with error: ", err);
    });
    this.pendingMediaUploads.add(uploadPromise);
    uploadPromise.finally(() => {
      this.pendingMediaUploads.delete(uploadPromise);
    });
  }
  async handleUpload({
    media,
    traceId,
    observationId,
    field
  }) {
    try {
      await uploadMedia({
        apiClient: this.apiClient,
        media,
        traceId,
        observationId,
        field,
        logger: this.logger,
        signal: this.signal
      });
    } catch {
      this.logger.error(this.signal?.aborted ? "Media upload cancelled by owning runtime" : "Media upload failed");
    }
  }
};
function normalizeBase64Content(content) {
  if (!content.startsWith("data:")) {
    return { base64Content: content };
  }
  const base64Start = content.indexOf(";base64,");
  if (base64Start === -1) {
    return;
  }
  const base64Content = content.slice(base64Start + ";base64,".length);
  if (!base64Content) {
    return;
  }
  return { base64Content };
}

// src/media-api.ts
import {
  LangfuseAPIError,
  LANGFUSE_SDK_VERSION,
  bytesToBase64
} from "@langfuse/core";
function createMediaApi(config) {
  const baseUrl = config.baseUrl.replace(/\/+$/, "");
  const headers = new Headers(config.additionalHeaders);
  if (config.publicKey !== void 0 && config.secretKey !== void 0) {
    headers.set("Authorization", `Basic ${bytesToBase64(new TextEncoder().encode(`${config.publicKey}:${config.secretKey}`))}`);
  }
  headers.set("X-Langfuse-Sdk-Name", "javascript");
  headers.set("X-Langfuse-Sdk-Version", LANGFUSE_SDK_VERSION);
  if (config.publicKey !== void 0) headers.set("X-Langfuse-Public-Key", config.publicKey);
  if (!headers.has("Content-Type")) headers.set("Content-Type", "application/json");
  async function request(method, path, body, options) {
    options?.abortSignal?.throwIfAborted();
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), (options?.timeoutInSeconds ?? 60) * 1e3);
    const signal = options?.abortSignal ? AbortSignal.any([controller.signal, options.abortSignal]) : controller.signal;
    let reader;
    try {
      const response = await fetch(baseUrl + path, { method, headers, body: JSON.stringify(body), signal, redirect: "manual" });
      if (!response.ok) {
        throw new LangfuseAPIError({
          statusCode: response.status,
          message: "Media API request failed",
          rawResponse: {
            headers: response.headers,
            status: response.status,
            statusText: response.statusText,
            type: response.type,
            redirected: response.redirected,
            url: ""
          }
        });
      }
      reader = response.body?.getReader();
      const decoder = new TextDecoder();
      let text = "";
      let size = 0;
      while (reader) {
        const chunk = await reader.read();
        if (chunk.done) break;
        size += chunk.value.byteLength;
        if (size > 65536) throw new Error("Media API response exceeded its byte ceiling");
        text += decoder.decode(chunk.value, { stream: true });
      }
      return text + decoder.decode();
    } catch (error) {
      if (error instanceof LangfuseAPIError) throw error;
      throw new Error("Media API request failed or was cancelled");
    } finally {
      clearTimeout(timer);
      controller.abort();
      reader?.releaseLock();
    }
  }
  return { media: {
    async getUploadUrl(body, options) {
      const text = await request("POST", "/api/public/media", body, options);
      let response;
      try {
        response = JSON.parse(text);
      } catch {
        throw new Error("Invalid media allocation acknowledgement");
      }
      if (!response || typeof response !== "object" || Array.isArray(response)) throw new Error("Invalid media allocation acknowledgement");
      const value = response;
      if (typeof value.mediaId !== "string" || !value.mediaId || value.uploadUrl != null && typeof value.uploadUrl !== "string") {
        throw new Error("Invalid media allocation acknowledgement");
      }
      return { mediaId: value.mediaId, ...typeof value.uploadUrl === "string" ? { uploadUrl: value.uploadUrl } : {} };
    },
    async patch(id, body, options) {
      await request("PATCH", `/api/public/media/${encodeURIComponent(id)}`, body, options);
    }
  } };
}

// src/size-limited-span-exporter.ts
import { getEnv, getGlobalLogger as getGlobalLogger3 } from "@langfuse/core";
import { ExportResultCode } from "@opentelemetry/core";
var DEFAULT_MAX_BATCH_SIZE_BYTES = 64 * 1024 * 1024;
function getBatchSizeLowerBoundBytes(spans) {
  let bytes = 0;
  for (const span of spans) {
    bytes += span.name.length + (span.status.message?.length ?? 0) + getAttributesLowerBoundBytes(span.attributes);
    for (const event of span.events) {
      bytes += event.name.length + getAttributesLowerBoundBytes(event.attributes);
    }
    for (const link of span.links) {
      bytes += getAttributesLowerBoundBytes(link.attributes);
    }
  }
  return bytes;
}
function getAttributesLowerBoundBytes(attributes = {}) {
  let bytes = 0;
  for (const [key, value] of Object.entries(attributes)) {
    bytes += key.length;
    if (typeof value === "string") {
      bytes += value.length;
    } else if (Array.isArray(value)) {
      for (const item of value) {
        if (typeof item === "string") bytes += item.length;
      }
    }
  }
  return bytes;
}
function resolveMaxBatchSizeBytes(rawValue) {
  const normalizedValue = rawValue?.trim();
  if (!normalizedValue) return DEFAULT_MAX_BATCH_SIZE_BYTES;
  const parsedValue = /^\d+$/.test(normalizedValue) ? Number(normalizedValue) : Number.NaN;
  if (Number.isSafeInteger(parsedValue) && parsedValue > 0) {
    return parsedValue;
  }
  getGlobalLogger3().warn(
    "Invalid LANGFUSE_OTEL_MAX_BATCH_SIZE_BYTES. Using the default limit.",
    { defaultMaxBatchSizeBytes: DEFAULT_MAX_BATCH_SIZE_BYTES }
  );
  return DEFAULT_MAX_BATCH_SIZE_BYTES;
}
function resolveMaxBatchSizeBytesFromEnvironment() {
  return resolveMaxBatchSizeBytes(getEnv("LANGFUSE_OTEL_MAX_BATCH_SIZE_BYTES"));
}
var SizeLimitedSpanExporter = class {
  delegate;
  maxBatchSizeBytes;
  constructor(params) {
    this.delegate = params.delegate;
    this.maxBatchSizeBytes = params.maxBatchSizeBytes;
  }
  export(spans, resultCallback) {
    const sizeLowerBoundBytes = getBatchSizeLowerBoundBytes(spans);
    if (sizeLowerBoundBytes > this.maxBatchSizeBytes) {
      getGlobalLogger3().warn(
        "Dropping OpenTelemetry span batch because it exceeds the configured byte limit.",
        {
          maxBatchSizeBytes: this.maxBatchSizeBytes,
          sizeLowerBoundBytes,
          spanCount: spans.length
        }
      );
      resultCallback({
        code: ExportResultCode.FAILED,
        error: new Error(
          `OpenTelemetry span batch size of at least ${sizeLowerBoundBytes} bytes exceeds the configured limit of ${this.maxBatchSizeBytes} bytes.`
        )
      });
      return;
    }
    this.delegate.export(spans, resultCallback);
  }
  forceFlush() {
    return this.delegate.forceFlush?.() ?? Promise.resolve();
  }
  shutdown() {
    return this.delegate.shutdown();
  }
};

// src/span-filter.ts
import { LANGFUSE_TRACER_NAME } from "@langfuse/core";
var KNOWN_LLM_INSTRUMENTATION_SCOPE_PREFIXES = [
  LANGFUSE_TRACER_NAME,
  "agent_framework",
  "ai",
  "haystack",
  "langsmith",
  "litellm",
  "openinference",
  "opentelemetry.instrumentation.anthropic",
  "opentelemetry.instrumentation.aws_bedrock",
  "opentelemetry.instrumentation.bedrock",
  "opentelemetry.instrumentation.gemini",
  "opentelemetry.instrumentation.google_genai",
  "opentelemetry.instrumentation.google_generativeai",
  "opentelemetry.instrumentation.openai",
  "opentelemetry.instrumentation.openai_v2",
  "opentelemetry.instrumentation.vertex_ai",
  "opentelemetry.instrumentation.vertexai",
  "strands-agents",
  "vllm"
];
var EXACT_LLM_INSTRUMENTATION_SCOPES = /* @__PURE__ */ new Set(["ai"]);
function isLangfuseSpan(span) {
  return span.instrumentationScope.name === LANGFUSE_TRACER_NAME;
}
function isGenAISpan(span) {
  return Object.keys(span.attributes).some(
    (attributeKey) => attributeKey.startsWith("gen_ai.")
  );
}
function isKnownLLMInstrumentor(span) {
  const scope = span.instrumentationScope.name;
  return KNOWN_LLM_INSTRUMENTATION_SCOPE_PREFIXES.some(
    (prefix) => scope === prefix || !EXACT_LLM_INSTRUMENTATION_SCOPES.has(prefix) && scope.startsWith(`${prefix}.`)
  );
}
function isDefaultExportSpan(span) {
  return isLangfuseSpan(span) || isGenAISpan(span) || isKnownLLMInstrumentor(span);
}

// src/span-processor.ts
var LangfuseSpanProcessor = class {
  pendingEndedSpans = /* @__PURE__ */ new Set();
  publicKey;
  baseUrl;
  environment;
  release;
  mask;
  shouldExportSpan;
  mediaUploadEnabled;
  apiClient;
  processor;
  mediaService;
  spanExportExpectationById = /* @__PURE__ */ new Map();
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
  constructor(params) {
    const logger = getGlobalLogger4();
    const publicKey = params?.publicKey ?? getEnv2("LANGFUSE_PUBLIC_KEY");
    const secretKey = params?.secretKey ?? getEnv2("LANGFUSE_SECRET_KEY");
    const baseUrl = params?.baseUrl ?? getEnv2("LANGFUSE_BASE_URL") ?? getEnv2("LANGFUSE_BASEURL") ?? // legacy v2
    "https://cloud.langfuse.com";
    if (!params?.exporter && !publicKey) {
      logger.warn(
        "No exporter configured and no public key provided in constructor or as LANGFUSE_PUBLIC_KEY env var. Span exports will fail."
      );
    }
    if (!params?.exporter && !secretKey) {
      logger.warn(
        "No exporter configured and no secret key provided in constructor or as LANGFUSE_SECRET_KEY env var. Span exports will fail."
      );
    }
    if (params?.exporter && params.compression !== void 0) {
      logger.warn(
        "The compression option is ignored because a custom exporter was provided. Configure compression on the exporter instead."
      );
    }
    const flushAt = params?.flushAt ?? getEnv2("LANGFUSE_FLUSH_AT");
    const flushIntervalSeconds = params?.flushInterval ?? getEnv2("LANGFUSE_FLUSH_INTERVAL");
    const authHeaderValue = base64Encode(`${publicKey}:${secretKey}`);
    const timeoutSeconds = params?.timeout ?? Number(getEnv2("LANGFUSE_TIMEOUT") ?? 5);
    const envMediaUploadEnabled = getEnv2("LANGFUSE_MEDIA_UPLOAD_ENABLED");
    const mediaUploadEnabled = params?.mediaUploadEnabled ?? (envMediaUploadEnabled ? !["false", "0"].includes(envMediaUploadEnabled.toLowerCase()) : true);
    const compression = (params?.compression !== void 0 ? resolveCompression(params.compression, "compression") : void 0) ?? resolveCompression(
      getEnv2("LANGFUSE_OTEL_COMPRESSION"),
      "LANGFUSE_OTEL_COMPRESSION"
    ) ?? getOtelCompressionFromEnv() ?? CompressionAlgorithm.GZIP;
    const exporter = params?.exporter ? params.exporter : new SizeLimitedSpanExporter({
      maxBatchSizeBytes: resolveMaxBatchSizeBytesFromEnvironment(),
      delegate: new OTLPTraceExporter({
        url: `${baseUrl}/api/public/otel/v1/traces`,
        headers: withDefaultHeaders(
          {
            Authorization: `Basic ${authHeaderValue}`,
            "x-langfuse-sdk-name": "javascript",
            "x-langfuse-sdk-version": LANGFUSE_SDK_VERSION2,
            "x-langfuse-public-key": publicKey ?? "<missing>",
            "x-langfuse-ingestion-version": "4"
          },
          params?.additionalHeaders
        ),
        timeoutMillis: timeoutSeconds * 1e3,
        compression
      })
    });
    this.processor = params?.exportMode === "immediate" ? new SimpleSpanProcessor({ exporter }) : new BatchSpanProcessor({
      exporter,
      maxExportBatchSize: flushAt ? Number(flushAt) : void 0,
      scheduledDelayMillis: flushIntervalSeconds ? Number(flushIntervalSeconds) * 1e3 : void 0
    });
    this.publicKey = publicKey;
    this.baseUrl = baseUrl;
    this.environment = params?.environment ?? getEnv2("LANGFUSE_TRACING_ENVIRONMENT");
    this.release = params?.release ?? getEnv2("LANGFUSE_RELEASE");
    this.mask = params?.mask;
    this.shouldExportSpan = params?.shouldExportSpan ?? (({ otelSpan }) => isDefaultExportSpan(otelSpan));
    this.mediaUploadEnabled = mediaUploadEnabled;
    this.apiClient = createMediaApi({
      baseUrl: this.baseUrl,
      publicKey: this.publicKey,
      secretKey,
      additionalHeaders: params?.additionalHeaders
    });
    this.mediaService = new MediaService({ apiClient: this.apiClient, signal: params?.mediaUploadSignal });
    logger.debug("Initialized LangfuseSpanProcessor with params:", {
      publicKey,
      baseUrl,
      environment: this.environment,
      release: this.release,
      timeoutSeconds,
      flushAt,
      flushIntervalSeconds,
      mediaUploadEnabled,
      compression
    });
  }
  get logger() {
    return getGlobalLogger4();
  }
  /**
   * Called when a span is started. Adds environment, release, and propagated attributes to the span.
   *
   * @param span - The span that was started
   * @param parentContext - The parent context
   *
   * @override
   */
  onStart(span, parentContext) {
    const propagatedAttributes = getPropagatedAttributesFromContext(parentContext);
    if (span.attributes[LangfuseOtelSpanAttributes2.OBSERVATION_PROMPT_NAME] != null) {
      delete propagatedAttributes[LangfuseOtelSpanAttributes2.OBSERVATION_PROMPT_NAME];
      delete propagatedAttributes[LangfuseOtelSpanAttributes2.OBSERVATION_PROMPT_VERSION];
    }
    span.setAttributes({
      [LangfuseOtelSpanAttributes2.ENVIRONMENT]: this.environment,
      [LangfuseOtelSpanAttributes2.RELEASE]: this.release,
      ...propagatedAttributes
    });
    try {
      this.markAppRootCandidate(span, parentContext);
    } catch (err) {
      this.logger.debug(
        "App-root start-time check failed. Span will not be marked as app root.",
        { spanName: span.name },
        err
      );
    }
    return this.processor.onStart(span, parentContext);
  }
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
  onEnd(span) {
    this.spanExportExpectationById.delete(span.spanContext().spanId);
    const processEndedSpanPromise = this.processEndedSpan(span).catch((err) => {
      this.logger.error(err);
    });
    this.pendingEndedSpans.add(processEndedSpanPromise);
    void processEndedSpanPromise.finally(
      () => this.pendingEndedSpans.delete(processEndedSpanPromise)
    );
  }
  /**
   * Forces an immediate flush of all pending spans and media uploads.
   *
   * @returns Promise that resolves when all pending operations are complete
   *
   * @override
   */
  async forceFlush() {
    await Promise.all(Array.from(this.pendingEndedSpans));
    await Promise.all([this.processor.forceFlush(), this.mediaService.flush()]);
  }
  /**
   * Gracefully shuts down the processor, ensuring all pending operations are completed.
   *
   * @returns Promise that resolves when shutdown is complete
   *
   * @override
   */
  async shutdown() {
    await this.forceFlush();
    return this.processor.shutdown();
  }
  async processEndedSpan(span) {
    try {
      if (this.shouldExportSpan({ otelSpan: span }) === false) {
        this.logger.debug("Dropped span due to shouldExportSpan filter.", {
          spanName: span.name,
          instrumentationScope: span.instrumentationScope.name
        });
        return;
      }
    } catch (err) {
      this.logger.error(
        "shouldExportSpan failed with error. Dropping span.",
        {
          spanName: span.name,
          instrumentationScope: span.instrumentationScope.name
        },
        err
      );
      return;
    }
    await this.applyMaskInPlace(span);
    if (this.mediaUploadEnabled) {
      await this.mediaService.process(span);
    }
    if (this.logger.isLevelEnabled(LogLevel.DEBUG)) {
      this.logger.debug(
        `Processed span:
${JSON.stringify(
          {
            name: span.name,
            traceId: span.spanContext().traceId,
            spanId: span.spanContext().spanId,
            parentSpanId: span.parentSpanContext?.spanId ?? null,
            attributes: span.attributes,
            startTime: new Date(hrTimeToMilliseconds(span.startTime)),
            endTime: new Date(hrTimeToMilliseconds(span.endTime)),
            durationMs: hrTimeToMilliseconds(span.duration),
            kind: span.kind,
            status: span.status,
            resource: span.resource.attributes,
            instrumentationScope: span.instrumentationScope
          },
          null,
          2
        )}`
      );
    }
    this.processor.onEnd(span);
  }
  markAppRootCandidate(span, parentContext) {
    const traceId = span.spanContext().traceId;
    const spanId = span.spanContext().spanId;
    const parentSpanId = span.parentSpanContext?.spanId;
    const expectedExportedAtStart = this.isExpectedExportedAtStart(span);
    const propagatedClaim = getLangfuseTraceIdFromBaggage(parentContext);
    const isParentExpectedExported = parentSpanId !== void 0 ? this.spanExportExpectationById.get(parentSpanId) === true : false;
    const suppressedByParentClaim = propagatedClaim === traceId;
    this.spanExportExpectationById.set(spanId, expectedExportedAtStart);
    const markAppRoot = expectedExportedAtStart && !isParentExpectedExported && !suppressedByParentClaim;
    if (markAppRoot) {
      span.setAttribute(LangfuseOtelSpanAttributes2.IS_APP_ROOT, true);
    }
  }
  isExpectedExportedAtStart(span) {
    const readable = span;
    try {
      return this.shouldExportSpan({ otelSpan: readable }) === true;
    } catch (err) {
      this.logger.debug(
        "shouldExportSpan threw during app-root start-time check. Span will not be marked as app root.",
        {
          spanName: span.name,
          instrumentationScope: readable.instrumentationScope.name
        },
        err
      );
      return false;
    }
  }
  async applyMaskInPlace(span) {
    if (!this.mask) return;
    const maskCandidates = [
      LangfuseOtelSpanAttributes2.OBSERVATION_INPUT,
      LangfuseOtelSpanAttributes2.TRACE_INPUT,
      LangfuseOtelSpanAttributes2.OBSERVATION_OUTPUT,
      LangfuseOtelSpanAttributes2.TRACE_OUTPUT,
      LangfuseOtelSpanAttributes2.TRACE_METADATA
    ];
    for (const maskCandidate of maskCandidates) {
      if (maskCandidate in span.attributes) {
        span.attributes[maskCandidate] = await this.applyMask(
          span.attributes[maskCandidate]
        );
      }
    }
    const observationMetadataPrefix = `${LangfuseOtelSpanAttributes2.OBSERVATION_METADATA}.`;
    for (const key of Object.keys(span.attributes)) {
      if (key === LangfuseOtelSpanAttributes2.OBSERVATION_METADATA || key.startsWith(observationMetadataPrefix)) {
        await this.applyMaskToObservationMetadata(span, key);
      }
    }
  }
  /**
   * Observation metadata values are JSON-encoded (see
   * `serializeMetadataValue`). Decode the value, mask the decoded value and
   * JSON-encode the result again, so the mask never sees the encoding and the
   * attribute stays valid JSON. If the masked value is not written by
   * `serializeMetadataValue` (e.g. the mask returns null or undefined), the
   * attribute is removed, as if the metadata value had been null. A stored
   * `"null"` that the mask returns as null is kept.
   */
  async applyMaskToObservationMetadata(span, key) {
    const raw = span.attributes[key];
    let decoded = raw;
    if (typeof raw === "string") {
      try {
        decoded = JSON.parse(raw);
      } catch {
      }
    }
    const masked = await this.applyMask(decoded);
    const serialized = decoded === null && masked === null ? "null" : serializeMetadataValue(masked);
    if (serialized === void 0) {
      delete span.attributes[key];
    } else {
      span.attributes[key] = serialized;
    }
  }
  async applyMask(data) {
    if (!this.mask) return data;
    try {
      return await this.mask({ data });
    } catch (err) {
      this.logger.warn(
        `Applying mask function failed due to error, fully masking property. Error: ${err}`
      );
      return "<fully masked due to failed mask function>";
    }
  }
};
function resolveCompression(value, setting) {
  const normalized = value?.trim().toLowerCase();
  if (!normalized) return void 0;
  if (normalized === CompressionAlgorithm.GZIP) {
    return CompressionAlgorithm.GZIP;
  }
  if (normalized === CompressionAlgorithm.NONE) {
    return CompressionAlgorithm.NONE;
  }
  getGlobalLogger4().warn(
    `Invalid ${setting} value "${value}". Expected "gzip" or "none". Falling back to the next compression setting, then gzip.`
  );
  return void 0;
}
function getOtelCompressionFromEnv() {
  if (typeof process === "undefined" || !process.env) return void 0;
  for (const key of [
    "OTEL_EXPORTER_OTLP_TRACES_COMPRESSION",
    "OTEL_EXPORTER_OTLP_COMPRESSION"
  ]) {
    const value = process.env[key]?.trim().toLowerCase();
    if (value === CompressionAlgorithm.GZIP) return CompressionAlgorithm.GZIP;
    if (value === CompressionAlgorithm.NONE) return CompressionAlgorithm.NONE;
  }
  return void 0;
}
export {
  KNOWN_LLM_INSTRUMENTATION_SCOPE_PREFIXES,
  LangfuseSpanProcessor,
  isDefaultExportSpan,
  isGenAISpan,
  isKnownLLMInstrumentor,
  isLangfuseSpan
};
