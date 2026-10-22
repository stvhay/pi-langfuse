import assert from "node:assert/strict";
import { createServer } from "node:http";
import { once } from "node:events";
import { gunzipSync } from "node:zlib";
import test from "node:test";
import { TracerProvider } from "@opentelemetry/sdk-trace";
import { getRuntime, forceShutdownRuntime } from "../src/langfuse.ts";
import { state } from "../src/state.ts";

// No live credentials or endpoint: prove the actual lazy bootstrap, not a shim.
test("runtime bootstraps OTel 3 with environment resources and v4 HTTP export", async () => {
  const requests: { url?: string; version?: string; sdk?: string; service?: string }[] = [];
  const server = createServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on("data", chunk => chunks.push(chunk));
    request.on("end", () => {
      const bytes = Buffer.concat(chunks);
      const body = request.headers["content-encoding"] === "gzip" ? gunzipSync(bytes) : bytes;
      const payload = body.length ? JSON.parse(body.toString()) : {};
      const service = payload.resourceSpans?.[0]?.resource?.attributes?.find(
        (attribute: { key: string }) => attribute.key === "service.name")?.value?.stringValue;
      requests.push({ url: request.url, version: request.headers["x-langfuse-ingestion-version"] as string,
        sdk: request.headers["x-langfuse-sdk-version"] as string, service });
      response.writeHead(200, { "Content-Type": "application/json" }).end("{}");
    });
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const previousConfig = state.config;
  const previousResource = process.env.OTEL_RESOURCE_ATTRIBUTES;
  process.env.OTEL_RESOURCE_ATTRIBUTES = "service.name=pi-runtime-bootstrap";
  state.config = { host: `http://127.0.0.1:${(server.address() as { port: number }).port}`,
    publicKey: "test-public", secretKey: "test-only" };
  try {
    const runtime = await getRuntime();
    assert.ok(runtime.tracerProvider instanceof TracerProvider);
    const observation = runtime.startObservation("bootstrap");
    assert.match(observation.traceId!, /^[a-f0-9]{32}$/);
    observation.end();
    await runtime.tracerProvider.forceFlush();
    assert.deepEqual(requests, [{ url: "/api/public/otel/v1/traces", version: "4", sdk: "6.0.1",
      service: "pi-runtime-bootstrap" }]);
  } finally {
    try { await forceShutdownRuntime(); }
    finally {
      state.config = previousConfig;
      if (previousResource === undefined) delete process.env.OTEL_RESOURCE_ATTRIBUTES;
      else process.env.OTEL_RESOURCE_ATTRIBUTES = previousResource;
      server.closeAllConnections();
      await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
    }
  }
});
