import type { ReadableSpan, SpanExporter } from "@opentelemetry/sdk-trace";
import { ExportResultCode } from "@opentelemetry/core";
import { JsonTraceSerializer } from "@opentelemetry/otlp-transformer";
import { LANGFUSE_SDK_VERSION } from "@langfuse/core";
import { gzipSync } from "node:zlib";
import { redactString, redactValue } from "./redaction.js";
import { getLimits } from "./limits.js";

interface Options {
  baseUrl: string;
  publicKey: string;
  secretKey: string;
  timeoutMs: number;
  maxBatchBytes: number;
  maxRetryBytes: number;
  maxRetryTotalBytes: number;
  onError: (error: Error) => void;
}
interface Unit { id: string; primary: string; safe: string }
interface Pending { id: string; safe: string; retryAt: number }
interface Batch { body: string; units: Pending[] }
type SendResult = { kind: "success" } | { kind: "retryable" | "terminal"; error: Error; retryAt?: number };
type JsonObject = Record<string, any>;
const PREFIX = '{"resourceSpans":[';
const SUFFIX = "]}";
const MAX_RESPONSE_BYTES = 65_536;

function sanitizeAttributes(attributes: JsonObject[] | undefined): JsonObject[] | undefined {
  return attributes?.map(attribute => {
    const name = String(attribute.key).split(".").at(-1)!;
    function clean(value: JsonObject): JsonObject {
      if (typeof value.stringValue === "string") {
        let decoded: unknown = value.stringValue;
        let encoded = false;
        try { decoded = JSON.parse(value.stringValue); encoded = true; } catch { /* plain string */ }
        // Compensate for the naming wrapper; apply depth limits to payload, not OTLP structure.
        const wrapped = redactValue({ [name]: decoded }, { maxDepth: getLimits().maxDepth + 1 }) as JsonObject;
        const redacted = wrapped[name];
        return { stringValue: encoded ? JSON.stringify(redacted) : String(redacted) };
      }
      if (value.arrayValue) return { arrayValue: { values: value.arrayValue.values.map(clean) } };
      if (value.kvlistValue) return { kvlistValue: { values: sanitizeAttributes(value.kvlistValue.values) } };
      return value;
    }
    return { ...attribute, value: clean(attribute.value) };
  });
}

function sanitizedResource(resource: JsonObject): JsonObject {
  return {
    ...resource,
    resource: { ...resource.resource, attributes: sanitizeAttributes(resource.resource?.attributes) },
    scopeSpans: resource.scopeSpans.map((scope: JsonObject) => ({
      ...scope,
      scope: { ...scope.scope, attributes: sanitizeAttributes(scope.scope?.attributes) },
      spans: scope.spans.map((span: JsonObject) => ({
        ...span,
        name: redactString(span.name),
        attributes: sanitizeAttributes(span.attributes),
        ...(span.status ? { status: { ...span.status, ...(span.status.message ? { message: redactString(span.status.message) } : {}) } } : {}),
        events: span.events?.map((event: JsonObject) => ({ ...event, name: redactString(event.name), attributes: sanitizeAttributes(event.attributes) })),
        links: span.links?.map((link: JsonObject) => ({ ...link, attributes: sanitizeAttributes(link.attributes) })),
      })),
    })),
  };
}

/** OTLP acknowledgement and replay boundary. Retry storage owns only sanitized JSON,
 * never ReadableSpan/resource references or the primary (possibly media-bearing) body.
 * Total retry retention remains uncapped unless the existing operator ceiling is set.
 */
export class OtlpDelivery implements SpanExporter {
  private readonly url: string;
  private readonly headers: Record<string, string>;
  private readonly gzip: boolean;
  private readonly abortController = new AbortController();
  private readonly pending = new Map<string, Pending>();
  private readonly inFlight = new Set<Promise<void>>();
  private shutdownDeadline = Number.POSITIVE_INFINITY;
  private closed = false;
  private retrySuppressed = false;
  private flushPromise?: Promise<void>;

  constructor(private readonly options: Options) {
    this.url = `${options.baseUrl.replace(/\/+$/, "")}/api/public/otel/v1/traces`;
    const endpoint = new URL(this.url);
    if (!["http:", "https:"].includes(endpoint.protocol) || endpoint.username || endpoint.password || endpoint.search || endpoint.hash) {
      throw new Error("Langfuse OTLP endpoint must be an HTTP(S) base URL without credentials, query or fragment");
    }
    this.headers = {
      Authorization: `Basic ${Buffer.from(`${options.publicKey}:${options.secretKey}`).toString("base64")}`,
      "Content-Type": "application/json",
      "x-langfuse-sdk-name": "javascript",
      "x-langfuse-sdk-version": LANGFUSE_SDK_VERSION,
      "x-langfuse-public-key": options.publicKey,
      "x-langfuse-ingestion-version": "4",
    };
    const compression = [process.env.LANGFUSE_OTEL_COMPRESSION, process.env.OTEL_EXPORTER_OTLP_TRACES_COMPRESSION,
      process.env.OTEL_EXPORTER_OTLP_COMPRESSION].map(value => value?.trim().toLowerCase())
      .find(value => value === "gzip" || value === "none") ?? "gzip";
    this.gzip = compression === "gzip";
  }

  get signal(): AbortSignal { return this.abortController.signal; }

  beginShutdown(deadline: number, signal: AbortSignal): void {
    this.shutdownDeadline = Math.min(this.shutdownDeadline, deadline);
    if (signal.aborted) this.abort();
    else signal.addEventListener("abort", () => this.abort(), { once: true });
  }

  abort(): void {
    this.closed = true;
    this.abortController.abort();
    this.pending.clear();
  }

  export(spans: ReadableSpan[], callback: Parameters<SpanExporter["export"]>[1]): void {
    if (this.closed) { callback({ code: ExportResultCode.FAILED, error: new Error("OTLP delivery is closed") }); return; }
    let units: Unit[];
    try {
      units = spans.map(span => {
        const bytes = JsonTraceSerializer.serializeRequest([span]);
        if (!bytes) throw new Error("OTLP span serialization failed");
        const resource = JSON.parse(Buffer.from(bytes).toString()).resourceSpans[0];
        const context = span.spanContext();
        return { id: `${context.traceId}:${context.spanId}`, primary: JSON.stringify(resource), safe: JSON.stringify(sanitizedResource(resource)) };
      });
    } catch {
      callback({ code: ExportResultCode.FAILED, error: new Error("OTLP span serialization failed") });
      return;
    }
    const task = this.deliver(units).then(() => callback({ code: ExportResultCode.SUCCESS }), error => {
      this.options.onError(error);
      callback({ code: ExportResultCode.FAILED, error });
    });
    this.inFlight.add(task);
    void task.finally(() => this.inFlight.delete(task));
  }

  private batches(units: Pending[], ceiling: number, errors: Error[]): Batch[] {
    const batches: Batch[] = [];
    let selected: Pending[] = [];
    let bytes = Buffer.byteLength(PREFIX + SUFFIX);
    const finish = () => {
      if (selected.length) batches.push({ body: PREFIX + selected.map(unit => unit.safe).join(",") + SUFFIX, units: selected });
      selected = [];
      bytes = Buffer.byteLength(PREFIX + SUFFIX);
    };
    for (const unit of units) {
      const size = Buffer.byteLength(unit.safe);
      if (size + Buffer.byteLength(PREFIX + SUFFIX) > ceiling) {
        this.pending.delete(unit.id);
        errors.push(new Error(`OTLP single span exceeds the ${ceiling} byte request ceiling`));
        continue;
      }
      if (bytes + size + (selected.length ? 1 : 0) > ceiling) finish();
      bytes += size + (selected.length ? 1 : 0);
      selected.push(unit);
    }
    finish();
    return batches;
  }

  private enqueue(units: Pending[]): void {
    if (this.closed || this.retrySuppressed) return;
    for (const unit of units) this.pending.set(unit.id, unit);
    if (!Number.isFinite(this.options.maxRetryTotalBytes)) return;
    const bytes = [...this.pending.values()].reduce((sum, unit) => sum + Buffer.byteLength(unit.safe),
      Buffer.byteLength(PREFIX + SUFFIX) + Math.max(0, this.pending.size - 1));
    if (bytes > this.options.maxRetryTotalBytes) {
      this.retrySuppressed = true;
      this.pending.clear();
      this.options.onError(new Error("OTLP replay exceeds the configured total fallback byte ceiling; replay suppressed"));
    }
  }

  private async deliver(units: Unit[]): Promise<void> {
    const deadline = Math.min(Date.now() + this.options.timeoutMs, this.shutdownDeadline);
    const errors: Error[] = [];
    const safe = new Map(units.map(unit => [unit.id, unit.safe]));
    const retryIds = new Set<string>();
    const primaryBatches = this.batches(units.map(unit => ({ id: unit.id, safe: unit.primary, retryAt: 0 })), this.options.maxBatchBytes, errors);
    for (const unit of units) unit.primary = "";
    for (const batch of primaryBatches) {
      const result = await this.send(batch.body, deadline);
      batch.body = "";
      for (const unit of batch.units) unit.safe = "";
      if (result.kind === "success") {
        for (const unit of batch.units) this.pending.delete(unit.id);
      } else if (result.kind === "retryable") {
        for (const unit of batch.units) retryIds.add(unit.id);
        this.enqueue(batch.units.map(unit => ({ id: unit.id, safe: safe.get(unit.id)!, retryAt: result.retryAt ?? Date.now() + 1_000 })));
        if (this.retrySuppressed || this.closed) errors.push(result.error);
      } else errors.push(result.error);
    }
    await this.retry(retryIds, deadline, 5, errors);
    if (errors.length) throw errors[0];
  }

  private async retry(ids: Set<string>, deadline: number, attempts: number, errors: Error[]): Promise<void> {
    for (let attempt = 0; attempt < attempts; attempt++) {
      if ((this.closed || this.retrySuppressed) && ids.size) break;
      const pending = [...this.pending.values()].filter(unit => ids.has(unit.id));
      if (!pending.length) return;
      const earliest = Math.min(...pending.map(unit => unit.retryAt));
      const stopAt = Math.min(deadline, this.shutdownDeadline);
      if (this.closed || earliest >= stopAt || Date.now() >= stopAt) break;
      if (earliest > Date.now()) {
        await new Promise<void>(resolve => {
          const done = () => { clearTimeout(timer); this.abortController.signal.removeEventListener("abort", done); resolve(); };
          const timer = setTimeout(done, earliest - Date.now());
          this.abortController.signal.addEventListener("abort", done, { once: true });
        });
      }
      if (this.closed || this.retrySuppressed) break;
      const ready = pending.filter(unit => unit.retryAt <= Date.now());
      for (const batch of this.batches(ready, Math.min(this.options.maxBatchBytes, this.options.maxRetryBytes), errors)) {
        const result = await this.send(batch.body, deadline);
        if (result.kind === "retryable") {
          for (const unit of batch.units) unit.retryAt = result.retryAt ?? Date.now() + Math.min(5_000, 1_000 * 2 ** (attempt + 1));
        } else {
          for (const unit of batch.units) this.pending.delete(unit.id);
          if (result.kind === "terminal") errors.push(result.error);
        }
      }
    }
    if (((this.closed || this.retrySuppressed) && ids.size > 0) || [...this.pending.keys()].some(id => ids.has(id))) {
      errors.push(new Error(this.retrySuppressed
        ? "OTLP replay suppressed by the configured total fallback byte ceiling"
        : "OTLP delivery failed within its retry/deadline budget"));
    }
  }

  private async send(body: string, deadline: number): Promise<SendResult> {
    const remaining = Math.min(deadline, this.shutdownDeadline) - Date.now();
    if (this.closed || remaining <= 0) return { kind: "retryable", error: new Error("OTLP delivery deadline expired") };
    const controller = new AbortController();
    const signal = AbortSignal.any([controller.signal, this.abortController.signal]);
    const timer = setTimeout(() => controller.abort(), remaining);
    let acknowledgedStatus = false;
    try {
      const bytes = Buffer.from(body);
      const response = await fetch(this.url, {
        method: "POST", redirect: "manual", signal,
        headers: { ...this.headers, ...(this.gzip ? { "Content-Encoding": "gzip" } : {}) },
        body: Uint8Array.from(this.gzip ? gzipSync(bytes) : bytes),
      });
      if (!response.ok) {
        const retryable = [429, 502, 503, 504].includes(response.status);
        const rawRetry = response.headers.get("retry-after");
        const seconds = rawRetry !== null && /^\d+$/.test(rawRetry) ? Number(rawRetry) : Number.NaN;
        const date = rawRetry !== null ? Date.parse(rawRetry) : Number.NaN;
        const retryAt = Number.isFinite(seconds) ? Date.now() + seconds * 1_000 : Number.isFinite(date) ? Math.max(Date.now(), date) : undefined;
        return { kind: retryable ? "retryable" : "terminal", error: new Error(`OTLP request failed with HTTP ${response.status}`), retryAt };
      }
      acknowledgedStatus = true;
      const chunks: Uint8Array[] = [];
      let size = 0;
      if (response.body) for await (const chunk of response.body) {
        size += chunk.byteLength;
        if (size > MAX_RESPONSE_BYTES) throw new Error("oversized acknowledgement");
        chunks.push(chunk);
      }
      const text = Buffer.concat(chunks).toString();
      const reply = text ? JSON.parse(text) : {};
      if (!reply || typeof reply !== "object" || Array.isArray(reply)) throw new Error("invalid acknowledgement");
      if (reply.partialSuccess !== undefined) {
        const partial = reply.partialSuccess;
        if (!partial || typeof partial !== "object" || Array.isArray(partial)) throw new Error("invalid partial acknowledgement");
        const rejected = Object.hasOwn(partial, "rejectedSpans") ? partial.rejectedSpans : 0;
        if (!((typeof rejected === "number" && Number.isSafeInteger(rejected)) || (typeof rejected === "string" && /^\d+$/.test(rejected))) || Number(rejected) < 0) throw new Error("invalid rejected count");
        if (Number(rejected) > 0) return { kind: "terminal", error: new Error("OTLP partial rejection; rejected IDs unavailable, batch not replayed") };
      }
      return { kind: "success" };
    } catch {
      return { kind: acknowledgedStatus ? "terminal" : "retryable", error: new Error(acknowledgedStatus
        ? "OTLP acknowledgement was invalid, incomplete or timed out" : "OTLP request failed or timed out") };
    } finally {
      clearTimeout(timer);
      controller.abort();
    }
  }

  forceFlush(): Promise<void> {
    if (this.flushPromise) return this.flushPromise;
    const work = (async () => {
      await Promise.allSettled([...this.inFlight]);
      const errors: Error[] = [];
      await this.retry(new Set(this.pending.keys()), Math.min(Date.now() + this.options.timeoutMs, this.shutdownDeadline), 1, errors);
      if (errors.length) { this.options.onError(errors[0]); throw errors[0]; }
    })();
    this.flushPromise = work;
    void work.finally(() => { this.flushPromise = undefined; }).catch(() => {});
    return work;
  }

  async shutdown(): Promise<void> {
    if (this.closed) return;
    try { await this.forceFlush(); } finally { this.abort(); }
  }
}
