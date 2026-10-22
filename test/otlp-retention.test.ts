import assert from "node:assert/strict";
import { createServer } from "node:http";
import { once } from "node:events";
import test from "node:test";
import { TracerProvider, type ReadableSpan } from "@opentelemetry/sdk-trace";
import { resourceFromAttributes } from "@opentelemetry/resources";
import { JsonTraceSerializer } from "@opentelemetry/otlp-transformer";
import { OtlpDelivery } from "../src/otlp-delivery.ts";

test("optional retention ceiling admits the exact serialized envelope boundary", async () => {
  let span!: ReadableSpan;
  const provider = new TracerProvider({ resource: resourceFromAttributes({}), spanProcessors: [{
    onStart() {}, onEnd(value) { span = value; }, async forceFlush() {}, async shutdown() {},
  }] });
  provider.getTracer("fixture").startSpan("byte-boundary").end();
  const bytes = JsonTraceSerializer.serializeRequest([span])!.byteLength;
  let requests = 0;
  const server = createServer((request, response) => {
    request.resume();
    request.on("end", () => {
      response.writeHead(++requests === 1 ? 503 : 200, { "Retry-After": "0", "Content-Type": "application/json" }).end("{}");
    });
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const delivery = new OtlpDelivery({
    baseUrl: `http://127.0.0.1:${(server.address() as { port: number }).port}`,
    publicKey: "fixture", secretKey: "fixture", timeoutMs: 500,
    maxBatchBytes: bytes, maxRetryBytes: bytes, maxRetryTotalBytes: bytes, onError() {},
  });
  try {
    const result = await new Promise<{ code: number }>(resolve => delivery.export([span], resolve));
    assert.equal(result.code, 0);
    assert.equal(requests, 2);
  } finally {
    await delivery.shutdown();
    await provider.shutdown();
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
});
