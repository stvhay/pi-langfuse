import assert from "node:assert/strict";
import { createServer, type IncomingHttpHeaders } from "node:http";
import { once } from "node:events";
import { readFile } from "node:fs/promises";
import { gunzipSync } from "node:zlib";
import test, { type TestContext } from "node:test";
import { getRuntime, forceShutdownRuntime, __setRuntimeForTest } from "../src/langfuse.ts";
import { state } from "../src/state.ts";

interface RequestRecord { path: string; headers: IncomingHttpHeaders; body: string }
type Reply = { status: number; body: string; retryAfter?: string };
async function fixture(t: TestContext, replies: Reply[] | ((request: RequestRecord, index: number) => Reply), onExport?: () => void) {
  const requests: RequestRecord[] = [];
  let exports = 0;
  const server = createServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on("data", chunk => chunks.push(chunk));
    request.on("end", () => {
      const bytes = Buffer.concat(chunks);
      const body = request.headers["content-encoding"] === "gzip" ? gunzipSync(bytes) : bytes;
      const record = { path: request.url!, headers: request.headers, body: body.toString() };
      requests.push(record);
      const reply = request.url === "/api/public/otel/v1/traces"
        ? typeof replies === "function" ? replies(record, exports++) : replies[Math.min(exports++, replies.length - 1)]
        : { status: 404, body: "{}" };
      response.writeHead(reply.status, { "Content-Type": "application/json", "Retry-After": reply.retryAfter ?? "0" }).end(reply.body);
      if (request.url === "/api/public/otel/v1/traces") onExport?.();
    });
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  state.config = { host: `http://127.0.0.1:${(server.address() as { port: number }).port}`, publicKey: "fixture", secretKey: "fixture" };
  process.env.LANGFUSE_MEDIA_UPLOAD_ENABLED = "false";
  process.env.LANGFUSE_TIMEOUT = "0.2";
  t.after(async () => {
    try { await forceShutdownRuntime(); }
    finally {
      state.config = null;
      delete process.env.LANGFUSE_MEDIA_UPLOAD_ENABLED;
      delete process.env.LANGFUSE_TIMEOUT;
      delete process.env.LANGFUSE_OTEL_COMPRESSION;
      delete process.env.LANGFUSE_OTEL_MAX_BATCH_SIZE_BYTES;
      delete process.env.PI_LANGFUSE_MAX_FALLBACK_TOTAL_BYTES;
      __setRuntimeForTest(null);
      server.closeAllConnections();
      await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
    }
  });
  return requests;
}
function spans(request: RequestRecord): Array<Record<string, any>> {
  return JSON.parse(request.body).resourceSpans.flatMap((resource: any) => resource.scopeSpans.flatMap((scope: any) => scope.spans));
}

test("runtime retains no legacy shadow store or deprecated trace transport", async t => {
  await fixture(t, [{ status: 200, body: "{}" }]);
  const runtime = await getRuntime();
  assert.equal("restFallback" in runtime, false);
  const source = await readFile(new URL("../src/langfuse.ts", import.meta.url), "utf8");
  assert.doesNotMatch(source, /\/api\/public\/(?:ingestion|traces)/);
});

test("concurrent lazy initialization returns one owning runtime", async t => {
  const requests = await fixture(t, [{ status: 200, body: "{}" }]);
  const [first, second] = await Promise.all([getRuntime(), getRuntime()]);
  assert.equal(first, second);
  first.startObservation("first").end();
  second.startObservation("second").end();
  await forceShutdownRuntime();
  assert.deepEqual(requests.flatMap(spans).map(span => span.name).sort(), ["first", "second"]);
});

function observeBackoff(t: TestContext): Promise<void> {
  let waiting!: () => void;
  const backoff = new Promise<void>(resolve => { waiting = resolve; });
  const originalTimeout = globalThis.setTimeout;
  // Observe the real timer without changing its behavior: cancellation must
  // happen after backoff has started, not merely after HTTP headers arrived.
  t.mock.method(globalThis, "setTimeout", ((callback: any, ms?: number, ...args: any[]) => {
    const timer = originalTimeout(callback, ms, ...args);
    if (callback.name === "done" && ms !== undefined && ms > 500 && ms <= 1_000) queueMicrotask(waiting);
    return timer;
  }) as typeof setTimeout);
  return backoff;
}

for (const compression of ["gzip", "none"]) {
  test(`accepted ${compression} OTLP delivery never polls or writes legacy endpoints`, async t => {
    const requests = await fixture(t, [{ status: 200, body: "{}" }]);
    process.env.LANGFUSE_OTEL_COMPRESSION = compression;
    const runtime = await getRuntime();
    runtime.startObservation("accepted").end();
    await forceShutdownRuntime();
    assert.equal(requests.length, 1);
    assert.equal(requests[0].path, "/api/public/otel/v1/traces");
    assert.equal(requests[0].headers["x-langfuse-ingestion-version"], "4");
    assert.equal(requests[0].headers["x-langfuse-sdk-name"], "javascript");
    assert.equal(requests[0].headers["x-langfuse-sdk-version"], "6.0.1");
    assert.equal(requests[0].headers["content-encoding"], compression === "gzip" ? "gzip" : undefined);
  });
}

test("retry keeps original IDs but retains only sanitized media snapshots", async t => {
  const requests = await fixture(t, [{ status: 503, body: "{}" }, { status: 200, body: "{}" }]);
  const runtime = await getRuntime();
  const media = "data:image/png;base64,aGVsbG8=";
  const observation = runtime.startObservation("retry", { input: { media } });
  observation.end();
  await runtime.tracerProvider.forceFlush();
  const exports = requests.filter(request => request.path.endsWith("/otel/v1/traces"));
  assert.equal(exports.length, 2);
  assert.ok(exports[0].body.includes(media), "primary capture keeps transient media when extraction is disabled");
  assert.equal(exports[1].body.includes(media), false);
  assert.match(exports[1].body, /media data URI omitted/);
  assert.equal(spans(exports[0])[0].traceId, observation.traceId);
  assert.equal(spans(exports[1])[0].traceId, observation.traceId);
  assert.equal(spans(exports[1])[0].spanId, observation.id);
});

test("retry privacy covers embedded/serialized/malformed media and preserves zero usage/cost", async t => {
  const requests = await fixture(t, [{ status: 503, body: "{}" }, { status: 200, body: "{}" }]);
  const runtime = await getRuntime();
  const media = "data:image/png;base64,aGVsbG8=";
  const input = {
    whole: media, embedded: `prefix ${media} suffix`, serialized: JSON.stringify({ image: media }),
    parameterized: "data:image/png;charset=utf-8;base64,aGVsbG8=",
    tokenType: `data:image/sk-${"x".repeat(32)};base64,aGVsbG8=`,
    pathType: "data:image//Users/alice;base64,aGVsbG8=",
  };
  const observation = runtime.startObservation("privacy", {
    input, output: input, model: media, modelParameters: { image: media }, metadata: { serialized: JSON.stringify(input) },
    statusMessage: media, usageDetails: { input: 0 }, costDetails: { input: 0 },
  }, { asType: "generation" });
  observation.end();
  await runtime.tracerProvider.forceFlush();
  const retry = requests[1];
  assert.doesNotMatch(retry.body, /data:|base64|aGVsbG8=|\/Users\/alice|sk-xxxxxxxx|@@@langfuseMedia/);
  assert.match(retry.body, /media data URI omitted/);
  const attributes = new Map(spans(retry)[0].attributes.map((attribute: any) => [attribute.key, attribute.value.stringValue]));
  assert.deepEqual(JSON.parse(attributes.get("langfuse.observation.usage_details") as string), { input: 0 });
  assert.deepEqual(JSON.parse(attributes.get("langfuse.observation.cost_details") as string), { input: 0 });
});

for (const scenario of [
  { label: "UTF-8 bytes", payload: "🙂".repeat(300_000), count: 4, batches: 2, minimum: 4_500_000 },
  { label: "aggregate above 32 MiB", payload: "x".repeat(2_000_000), count: 18, batches: 18, minimum: 32 * 1024 * 1024 },
]) {
 test(`retry has no default total-size skip and clamps batches (${scenario.label})`, async t => {
  const requests = await fixture(t, (_request, index) => ({ status: index === 0 ? 503 : 200, body: "{}" }));
  const previousString = process.env.PI_LANGFUSE_MAX_STRING_LENGTH;
  const previousBatch = process.env.PI_LANGFUSE_MAX_INGESTION_BATCH_BYTES;
  t.after(() => {
    if (previousString === undefined) delete process.env.PI_LANGFUSE_MAX_STRING_LENGTH;
    else process.env.PI_LANGFUSE_MAX_STRING_LENGTH = previousString;
    if (previousBatch === undefined) delete process.env.PI_LANGFUSE_MAX_INGESTION_BATCH_BYTES;
    else process.env.PI_LANGFUSE_MAX_INGESTION_BATCH_BYTES = previousBatch;
  });
  process.env.PI_LANGFUSE_MAX_STRING_LENGTH = "2000000";
  process.env.PI_LANGFUSE_MAX_INGESTION_BATCH_BYTES = "99000000";
  process.env.LANGFUSE_TIMEOUT = "10";
  const runtime = await getRuntime();
  for (let index = 0; index < scenario.count; index++) runtime.startObservation(`large-${index}`, { output: scenario.payload }).end();
  await runtime.tracerProvider.forceFlush();
  assert.ok(Buffer.byteLength(requests[0].body) > scenario.minimum);
  const retries = requests.slice(1);
  assert.equal(retries.length, scenario.batches);
  assert.ok(retries.every(request => Buffer.byteLength(request.body) <= 3_000_000));
  assert.deepEqual(retries.flatMap(spans).map(span => span.name), Array.from({ length: scenario.count }, (_, index) => `large-${index}`));
 });
}

for (const [name, response, message] of [
  ["partial rejection", '{"partialSuccess":{"rejectedSpans":"1","errorMessage":"private response"}}', /partial/i],
  ["malformed acknowledgement", "not-json private response", /acknowledgement/i],
  ["null rejection count", '{"partialSuccess":{"rejectedSpans":null}}', /acknowledgement/i],
] as const) {
  test(`${name} cannot become successful delivery or trigger blind replay`, async t => {
    const requests = await fixture(t, [{ status: 200, body: response }]);
    const runtime = await getRuntime();
    runtime.startObservation("rejected").end();
    await assert.rejects(runtime.tracerProvider.forceFlush(), message);
    await forceShutdownRuntime();
    assert.equal(requests.filter(request => request.path.endsWith("/otel/v1/traces")).length, 1);
  });
}

test("deadline cancellation during retry backoff cannot report successful delivery", async t => {
  const backoff = observeBackoff(t);
  const requests = await fixture(t, [{ status: 503, body: "{}", retryAfter: "1" }]);
  process.env.LANGFUSE_TIMEOUT = "5";
  const runtime = await getRuntime();
  runtime.startObservation("abort-during-retry").end();
  const exported = runtime.tracerProvider.forceFlush().then(() => true, () => false);
  await backoff;
  __setRuntimeForTest(runtime, 40);
  await forceShutdownRuntime();
  assert.equal(await exported, false);
  assert.equal(requests.length, 1);
});

test("exact body ceiling rejects an oversize span but still sends later valid spans", async t => {
  const requests = await fixture(t, [{ status: 200, body: "{}" }]);
  process.env.LANGFUSE_OTEL_MAX_BATCH_SIZE_BYTES = "1800";
  const runtime = await getRuntime();
  runtime.startObservation("oversize", { input: "é".repeat(3000) }).end();
  runtime.startObservation("valid").end();
  await assert.rejects(runtime.tracerProvider.forceFlush(), /ceiling/);
  assert.ok(requests.length > 0);
  for (const request of requests) assert.ok(Buffer.byteLength(request.body) <= 1800);
  assert.deepEqual(requests.flatMap(spans).map(span => span.name), ["valid"]);
});

test("concurrent retry-ceiling suppression cannot acknowledge failed exports", async t => {
  const backoff = observeBackoff(t);
  const requests = await fixture(t, request => spans(request)[0].name === "accepted-after-suppression"
    ? { status: 200, body: "{}" } : { status: 503, body: "{}", retryAfter: "1" });
  process.env.PI_LANGFUSE_MAX_FALLBACK_TOTAL_BYTES = "6000";
  process.env.LANGFUSE_TIMEOUT = "1.8";
  const runtime = await getRuntime();
  runtime.startObservation("A", { input: "x".repeat(2500) }).end();
  const a = runtime.tracerProvider.forceFlush().then(() => "accepted", () => "failed");
  await backoff;
  runtime.startObservation("B", { input: "y".repeat(2500) }).end();
  const b = runtime.tracerProvider.forceFlush().then(() => "accepted", () => "failed");
  assert.deepEqual(await Promise.all([a, b]), ["failed", "failed"]);
  assert.deepEqual(requests.flatMap(spans).map(span => span.name), ["A", "B"]);
  runtime.startObservation("accepted-after-suppression").end();
  await runtime.tracerProvider.forceFlush();
  assert.equal(spans(requests.at(-1)!)[0].name, "accepted-after-suppression");
});

for (const status of [200, 204]) {
  test(`empty HTTP ${status} acknowledgement preserves official OTel exporter compatibility`, async t => {
    const requests = await fixture(t, [{ status, body: "" }]);
    const runtime = await getRuntime();
    runtime.startObservation("empty-ack").end();
    await runtime.tracerProvider.forceFlush();
    await forceShutdownRuntime();
    assert.equal(requests.length, 1);
  });
}

test("v4 root IO and end payload reach the actual root observation", async t => {
  const requests = await fixture(t, [{ status: 200, body: "{}" }]);
  const runtime = await getRuntime();
  const root = runtime.startObservation("root-io");
  const child = root.startObservation!("root-io-child");
  child.setTraceIO?.({ input: { prompt: "root-input" } });
  child.end();
  root.end({ output: "final-output" });
  await runtime.tracerProvider.forceFlush();
  const rootSpan = requests.flatMap(spans).find(span => span.name === "root-io")!;
  const attributes = new Map(rootSpan.attributes.map((attribute: any) => [attribute.key, attribute.value.stringValue]));
  assert.equal(attributes.get("langfuse.observation.input"), JSON.stringify({ prompt: "root-input" }));
  assert.equal(attributes.get("langfuse.observation.output"), "final-output");
});

test("stopped observations and runtime handles cannot emit into a replacement project", async t => {
  await fixture(t, [{ status: 200, body: "{}" }]);
  const old = await getRuntime();
  const parent = old.startObservation("project-A-parent");
  parent.end();
  await forceShutdownRuntime();
  const requests = await fixture(t, [{ status: 200, body: "{}" }]);
  const replacement = await getRuntime();
  let childError: unknown;
  let rootError: unknown;
  try { parent.startObservation?.("project-A-child", { input: "project-A-private" }).end(); } catch (error) { childError = error; }
  try { old.startObservation("project-A-late", { input: "project-A-private" }).end(); } catch (error) { rootError = error; }
  await replacement.tracerProvider.forceFlush();
  assert.equal(requests.length, 0, "old handles crossed the project boundary");
  assert.match(String(childError), /stopped runtime/);
  assert.match(String(rootError), /stopped runtime/);
  replacement.startObservation("project-B-safe").end();
  await replacement.tracerProvider.forceFlush();
  assert.deepEqual(requests.flatMap(spans).map(span => span.name), ["project-B-safe"]);
});
