import assert from "node:assert/strict";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import test from "node:test";
import { gunzipSync } from "node:zlib";
import { context, ROOT_CONTEXT, trace } from "@opentelemetry/api";
import { AsyncLocalStorageContextManager } from "@opentelemetry/context-async-hooks";
import { TracerProvider, InMemorySpanExporter } from "@opentelemetry/sdk-trace";
import { defaultResource, detectResources, envDetector } from "@opentelemetry/resources";
import { setLangfuseTracerProvider, startObservation } from "@langfuse/tracing";

const require = createRequire(import.meta.url);
for (const moduleMode of ["import", "require"]) {
  const { LangfuseSpanProcessor } = moduleMode === "import" ? await import("@langfuse/otel") : require("@langfuse/otel");
  for (const exportMode of ["immediate", "batched"]) {
    test(`${moduleMode}/${exportMode}: real observations preserve parenting, masking, filtering and flush`, async () => {
      const exporter = new InMemorySpanExporter();
      const manager = new AsyncLocalStorageContextManager().enable();
      assert.equal(context.setGlobalContextManager(manager), true);
      const processor = new LangfuseSpanProcessor({
        exporter, exportMode, mediaUploadEnabled: false,
        mask: ({ data }) => typeof data === "string" ? data.replaceAll("private-value", "[MASKED]") : data,
      });
      const provider = new TracerProvider({ spanProcessors: [processor] });
      setLangfuseTracerProvider(provider);
      try {
        const root = startObservation("root", { input: "private-value" });
        const parentContext = trace.setSpanContext(ROOT_CONTEXT, { traceId: root.traceId, spanId: root.id, traceFlags: 1 });
        const child = context.with(parentContext, () => startObservation("child", { output: "safe" }));
        child.end();
        root.end();
        provider.getTracer("unrelated-instrumentation").startSpan("excluded").end();
        await provider.forceFlush();
        const spans = exporter.getFinishedSpans();
        assert.equal(spans.length, 2);
        const rootSpan = spans.find(span => span.name === "root");
        const childSpan = spans.find(span => span.name === "child");
        assert.equal(rootSpan.attributes["langfuse.observation.input"], "[MASKED]");
        assert.equal(childSpan.spanContext().traceId, rootSpan.spanContext().traceId);
        assert.equal(childSpan.parentSpanContext?.spanId, rootSpan.spanContext().spanId);
      } finally {
        try { await provider.shutdown(); }
        finally {
          setLangfuseTracerProvider(null);
          context.disable();
          manager.disable();
        }
      }
    });
  }
}

test("direct resources retain environment attributes without NodeSDK", () => {
  const previous = process.env.OTEL_RESOURCE_ATTRIBUTES;
  process.env.OTEL_RESOURCE_ATTRIBUTES = "service.name=pi-otel3-contract,probe.attribute=present";
  try {
    const resource = defaultResource().merge(detectResources({ detectors: [envDetector] }));
    assert.equal(resource.attributes["service.name"], "pi-otel3-contract");
    assert.equal(resource.attributes["probe.attribute"], "present");
  } finally {
    if (previous === undefined) delete process.env.OTEL_RESOURCE_ATTRIBUTES;
    else process.env.OTEL_RESOURCE_ATTRIBUTES = previous;
  }
});

for (const compression of ["none", "gzip"]) {
  test(`default HTTP exporter sends v4 SDK headers and valid ${compression} OTLP`, async () => {
    const requests = [];
    const server = createServer((request, response) => {
      const chunks = [];
      request.on("data", chunk => chunks.push(chunk));
      request.on("end", () => {
        requests.push({ url: request.url, headers: request.headers, body: Buffer.concat(chunks) });
        response.writeHead(200, { "Content-Type": "application/json" }).end("{}");
      });
    });
    await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
    const { LangfuseSpanProcessor } = await import("@langfuse/otel");
    const processor = new LangfuseSpanProcessor({
      baseUrl: `http://127.0.0.1:${server.address().port}`,
      publicKey: "pk-test-only", secretKey: "test-only",
      mediaUploadEnabled: false, shouldExportSpan: () => true, compression,
    });
    const provider = new TracerProvider({ spanProcessors: [processor] });
    try {
      provider.getTracer("http-contract").startSpan("v4-span").end();
      await provider.forceFlush();
      assert.equal(requests.length, 1);
      const request = requests[0];
      assert.equal(request.url, "/api/public/otel/v1/traces");
      assert.equal(request.headers["x-langfuse-ingestion-version"], "4");
      assert.equal(request.headers["x-langfuse-sdk-name"], "javascript");
      assert.equal(request.headers["x-langfuse-sdk-version"], "6.0.1");
      assert.equal(request.headers["content-encoding"], compression === "gzip" ? "gzip" : undefined);
      const body = compression === "gzip" ? gunzipSync(request.body) : request.body;
      assert.equal(JSON.parse(body.toString()).resourceSpans[0].scopeSpans[0].spans[0].name, "v4-span");
    } finally {
      try { await provider.shutdown(); }
      finally {
        server.closeAllConnections();
        await new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
      }
    }
  });
}
