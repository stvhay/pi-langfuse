import assert from "node:assert/strict";
import { createServer } from "node:http";
import test from "node:test";
import { __setRuntimeForTest, forceShutdownRuntime, getLastRuntimeError, sendScore } from "../src/langfuse.ts";
import { state } from "../src/state.ts";
import type { LangfuseRuntime } from "../src/types.ts";

type Reply = { status?: number; body?: unknown; retryAfter?: string };
async function fixture(t: any, replies: Reply[], threshold = 1) {
  const requests: { path: string; headers: Record<string, unknown>; body: any; raw: string }[] = [];
  const previousConfig = state.config;
  const previousLimit = process.env.PI_LANGFUSE_MAX_INGESTION_BATCH_BYTES;
  const server = createServer(async (request, response) => {
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    const raw = Buffer.concat(chunks).toString();
    requests.push({ path: request.url!, headers: request.headers, body: JSON.parse(raw), raw });
    const reply = replies.shift() ?? {};
    response.writeHead(reply.status ?? 202, {
      "Content-Type": "application/json", ...(reply.retryAfter ? { "Retry-After": reply.retryAfter } : {}),
    });
    response.end(JSON.stringify(reply.body ?? { message: "Accepted" }));
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  state.config = { host: `http://127.0.0.1:${(server.address() as any).port}/prefix`, publicKey: "fixture", secretKey: "fixture" };
  const rt: LangfuseRuntime = {
    startObservation() { throw new Error("unused"); }, propagateAttributes: (_, fn) => fn(),
    pendingScores: [], scoreFlushAt: threshold, scoreFlushIntervalMs: 60_000, scoreRequestTimeoutMs: 500,
    runtimeConfig: { ...state.config },
  };
  __setRuntimeForTest(rt, 1_000);
  t.after(async () => {
    __setRuntimeForTest(null);
    state.config = previousConfig;
    if (previousLimit === undefined) delete process.env.PI_LANGFUSE_MAX_INGESTION_BATCH_BYTES;
    else process.env.PI_LANGFUSE_MAX_INGESTION_BATCH_BYTES = previousLimit;
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
  });
  return { rt, requests };
}

const target = { traceId: "a".repeat(32) };

test("v4 score array preserves zero, timestamp, target, prefix and custom SDK headers", async t => {
  const { rt, requests } = await fixture(t, [{}]);
  await sendScore("metric", 0, target);
  await rt.scoreFlushPromise;
  assert.equal(requests[0].path, "/prefix/api/public/scores");
  assert.ok(Array.isArray(requests[0].body));
  const [score] = requests[0].body;
  assert.equal(score.value, 0);
  assert.equal(score.traceId, target.traceId);
  assert.match(score.id, /^[a-f0-9-]{36}$/);
  assert.match(score.timestamp, /^\d{4}-\d\d-\d\dT.*Z$/);
  assert.equal(requests[0].headers["x-langfuse-sdk-name"], "pi-langfuse");
  assert.equal(requests[0].headers["x-langfuse-sdk-version"], "1.7.0");
  assert.equal(rt.pendingScores?.length, 0);
});

test("score transport retry retains both ID and timestamp", async t => {
  const { rt, requests } = await fixture(t, [{ status: 503 }, {}]);
  await sendScore("metric", 1, target);
  await rt.scoreFlushPromise;
  assert.equal(rt.pendingScores?.length, 1);
  await forceShutdownRuntime();
  assert.equal(requests.length, 2);
  assert.deepEqual(requests[0].body, requests[1].body);
  assert.ok(requests[0].body[0].timestamp);
});

test("score byte splitting drains accepted prefixes before retrying a failed suffix", async t => {
  const { rt, requests } = await fixture(t, [{}, { status: 503 }, {}, {}], 3);
  process.env.PI_LANGFUSE_MAX_INGESTION_BATCH_BYTES = "600";
  for (const name of ["A", "B", "C"]) await sendScore(name.repeat(140), 1, target);
  await rt.scoreFlushPromise;
  assert.equal(rt.pendingScores?.length, 2);
  await forceShutdownRuntime();
  assert.equal(requests.length, 4);
  assert.ok(requests.every(request => Buffer.byteLength(request.raw) <= 600));
  assert.deepEqual(requests.map(request => request.body[0].name[0]), ["A", "B", "B", "C"]);
  assert.deepEqual(requests[1].body, requests[2].body);
});

for (const body of [
  { accepted: 0, rejected: 1, errors: [{ message: "private-response-sentinel" }] },
  { accepted: true, rejected: 0, errors: [] },
  { message: "Accepted", rejected: null },
  { message: "Accepted" },
  {},
]) {
  test(`score invalid/partial ACK is terminal and sanitized: ${JSON.stringify(body)}`, async t => {
    const { rt, requests } = await fixture(t, [{ status: 207, body }]);
    const before = getLastRuntimeError();
    await sendScore("metric", 0, target);
    await rt.scoreFlushPromise;
    assert.equal(rt.pendingScores?.length, 0);
    assert.notEqual(getLastRuntimeError(), before);
    assert.match(getLastRuntimeError()!.message, /rejected|acknowledgement/);
    assert.doesNotMatch(getLastRuntimeError()!.message, /private-response-sentinel/);
    await forceShutdownRuntime();
    assert.equal(requests.length, 1);
  });
}

for (const [status, retained] of [[400, 0], [422, 0], [429, 1], [503, 1]]) {
  test(`HTTP ${status} score classification retains ${retained} pending scores`, async t => {
    const { rt, requests } = await fixture(t, [{ status }]);
    await sendScore("metric", 1, target);
    await rt.scoreFlushPromise;
    assert.equal(rt.pendingScores?.length, retained);
    assert.equal(requests.length, 1);
  });
}

test("score Retry-After forbids an immediate shutdown replay", async t => {
  const { rt, requests } = await fixture(t, [{ status: 429, retryAfter: "60" }]);
  await sendScore("metric", 1, target);
  await rt.scoreFlushPromise;
  await forceShutdownRuntime();
  assert.equal(requests.length, 1);
  assert.equal(rt.pendingScores?.length, 1);
});

test("observed 207 cannot be replayed even when its response body fails", async t => {
  const { rt } = await fixture(t, []);
  let calls = 0;
  t.mock.method(globalThis, "fetch", async () => {
    calls++;
    return new Response(new ReadableStream({ start(controller) {
      controller.error(new Error("private interrupted response"));
    } }), { status: 207 });
  });
  await sendScore("metric", 0, target);
  await rt.scoreFlushPromise;
  assert.equal(rt.pendingScores?.length, 0);
  assert.match(getLastRuntimeError()!.message, /acknowledgement/);
  assert.doesNotMatch(getLastRuntimeError()!.message, /private interrupted/);
  await forceShutdownRuntime();
  assert.equal(calls, 1);
});

test("oversize score cannot suppress a later valid score", async t => {
  const { rt, requests } = await fixture(t, [{}], 2);
  process.env.PI_LANGFUSE_MAX_INGESTION_BATCH_BYTES = "600";
  await sendScore("x".repeat(700), 1, target);
  await sendScore("valid", 0, target);
  await rt.scoreFlushPromise;
  assert.equal(requests.length, 1);
  assert.equal(requests[0].body[0].name, "valid");
  assert.equal(rt.pendingScores?.length, 0);
});
