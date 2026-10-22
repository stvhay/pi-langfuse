import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { once } from "node:events";
import type { AddressInfo } from "node:net";
import { createServiceEvidencePort } from "../src/quality.ts";
import { state } from "../src/state.ts";

const interval = { fromTimestamp: "2026-10-01T00:00:00Z", toTimestamp: "2026-10-02T00:00:00Z" };
function observation(id: string, traceId = "trace-1", parentObservationId: string | null = null) {
  return {
    id, traceId, parentObservationId, startTime: "2026-10-01T12:00:00Z", endTime: null,
    projectId: "project-test", type: "SPAN", name: "root", traceName: "pi-agent",
    sessionId: "session-test", modelId: null, inputPrice: null, outputPrice: null, totalPrice: null,
  };
}
async function fixture(t: TestContext, pages: unknown[], onRequest?: (count: number) => void) {
  const requests: URL[] = [];
  const server = createServer((request, response) => {
    requests.push(new URL(request.url!, "http://localhost"));
    onRequest?.(requests.length);
    response.setHeader("Content-Type", "application/json");
    response.end(JSON.stringify(pages[Math.min(requests.length - 1, pages.length - 1)]));
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  state.config = { host: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, publicKey: "fixture", secretKey: "fixture" };
  t.after(async () => {
    state.config = null;
    server.closeAllConnections();
    await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
  });
  return requests;
}

test("v2 observations follow cursors, decode IO once, and preserve zero versus absent usage", async t => {
  const requests = await fixture(t, [
    { data: [{ ...observation("o1"), input: '{"prompt":"hello"}', output: '"{\\"literal\\":true}"', usageDetails: { cache_read_input_tokens: 0 }, costDetails: { input: 0 } }], meta: { cursor: "opaque-next" } },
    { data: [{ ...observation("o2"), input: null }], meta: { cursor: null } },
  ]);
  const result = await createServiceEvidencePort().observations({ ...interval, traceId: "trace-1", limit: 4, pageSize: 1 });
  assert.deepEqual(requests.map(url => url.pathname), ["/api/public/v2/observations", "/api/public/v2/observations"]);
  assert.equal(requests[1].searchParams.get("cursor"), "opaque-next");
  for (const url of requests) {
    assert.equal(url.searchParams.get("fromStartTime"), interval.fromTimestamp);
    assert.equal(url.searchParams.get("toStartTime"), interval.toTimestamp);
    assert.equal(url.searchParams.get("traceId"), "trace-1");
    assert.equal(url.searchParams.has("page"), false);
    assert.equal(url.searchParams.has("parseIoAsJson"), false);
    for (const field of ["core", "basic", "io", "metadata", "usage", "model"]) assert.ok(url.searchParams.get("fields")?.split(",").includes(field));
  }
  assert.equal(result.complete, true);
  assert.deepEqual(result.gaps, []);
  assert.equal(Object.hasOwn(result, "totalAvailable"), false);
  assert.deepEqual(result.items[0].input, { prompt: "hello" });
  assert.equal(result.items[0].output, '{"literal":true}');
  assert.deepEqual(result.items[0].usageDetails, { cache_read_input_tokens: 0 });
  assert.deepEqual(result.items[0].costDetails, { input: 0 });
  assert.equal(result.items[1].input, null);
  assert.equal(Object.hasOwn(result.items[1], "output"), false);
  assert.equal(Object.hasOwn(result.items[1], "usageDetails"), false);
});

test("v2 traces group child rows across pages and expose only root IO and metadata", async t => {
  const requests = await fixture(t, [
    { data: [{ ...observation("child", "trace-1", "root"), input: '"child-private"', metadata: { child: true } }], meta: { cursor: "root-page" } },
    { data: [{ ...observation("root"), input: '{"root":true}', output: "null", metadata: { owner: "root" } }], meta: { cursor: null } },
  ]);
  const result = await createServiceEvidencePort().traces({ ...interval, limit: 4, pageSize: 1 });
  assert.equal(requests[0].pathname, "/api/public/v2/observations");
  assert.ok(requests[0].searchParams.get("fields")?.split(",").includes("trace_context"));
  assert.equal(result.items.length, 1);
  assert.equal(result.items[0].id, "trace-1");
  assert.equal(result.items[0].name, "pi-agent");
  assert.equal(result.items[0].sessionId, "session-test");
  assert.equal(result.items[0].timestamp, "2026-10-01T12:00:00Z");
  assert.deepEqual(result.items[0].input, { root: true });
  assert.equal(result.items[0].output, null);
  assert.deepEqual(result.items[0].metadata, { owner: "root" });
  assert.doesNotMatch(JSON.stringify(result), /child-private/);
  assert.equal(result.complete, true);
  assert.equal(Object.hasOwn(result, "totalAvailable"), false);
});

test("truncated trace groups retain cursor and never borrow child IO or invent root timestamp", async t => {
  const requests = await fixture(t, [{ data: [{ ...observation("child", "trace-1", "root"), input: '"private-child"' }], meta: { cursor: "more" } }]);
  const result = await createServiceEvidencePort().traces({ ...interval, limit: 1 });
  assert.equal(requests.length, 1);
  assert.equal(result.items[0].id, "trace-1");
  assert.equal(Object.hasOwn(result.items[0], "input"), false);
  assert.equal(Object.hasOwn(result.items[0], "timestamp"), false);
  assert.equal(result.complete, false);
  assert.equal(result.nextCursor, "more");
  assert.ok(result.gaps.some(gap => gap.code === "limit-reached"));
  assert.ok(result.gaps.some(gap => gap.code === "root-unavailable"));
});

test("logical application roots may have physical parents", async t => {
  await fixture(t, [{ data: [{ ...observation("root", "trace-1", "external-parent"), isRootObservation: true, input: '"application-input"' }], meta: {} }]);
  const result = await createServiceEvidencePort().traces({ ...interval, limit: 2 });
  assert.equal(result.complete, true);
  assert.equal(result.items[0].input, "application-input");
});

for (const [name, pages, expectedGap, count] of [
  ["malformed cursor", [{ data: [observation("o1")], meta: { cursor: 7 } }], "malformed-metadata", 1],
  ["repeated cursor", [{ data: [observation("o1")], meta: { cursor: "same" } }, { data: [observation("o2")], meta: { cursor: "same" } }], "non-advancing-cursor", 2],
  ["repeated rows", [{ data: [observation("o1")], meta: { cursor: "a" } }, { data: [observation("o1")], meta: { cursor: "b" } }], "non-advancing-page", 1],
  ["empty nonterminal page", [{ data: [], meta: { cursor: "a" } }], "incomplete-response", 0],
] as const) {
  test(`v2 reader stops on ${name} without false completion`, async t => {
    const requests = await fixture(t, [...pages]);
    const result = await createServiceEvidencePort().observations({ ...interval, traceId: "trace-1", limit: 4, pageSize: 1 });
    assert.equal(result.complete, false);
    assert.equal(result.items.length, count);
    assert.ok(result.gaps.some(gap => gap.code === expectedGap), JSON.stringify(result.gaps));
    assert.ok(requests.length <= 2);
  });
}

test("ambiguous trace roots cannot expose arbitrary root payload", async t => {
  await fixture(t, [{ data: [{ ...observation("root-a"), input: '"private-a"' }, { ...observation("root-b"), input: '"private-b"' }], meta: {} }]);
  const result = await createServiceEvidencePort().traces({ ...interval, limit: 4 });
  assert.equal(result.items.length, 1);
  assert.equal(result.complete, false);
  assert.equal(Object.hasOwn(result.items[0], "input"), false);
  assert.ok(result.gaps.some(gap => gap.code === "ambiguous-root"));
});

test("span identity includes trace ID, not just span ID", async t => {
  await fixture(t, [{ data: [observation("same-span", "trace-a"), observation("same-span", "trace-b")], meta: {} }]);
  const result = await createServiceEvidencePort().traces({ ...interval, limit: 4 });
  assert.equal(result.complete, true);
  assert.deepEqual(result.items.map(row => row.id), ["trace-a", "trace-b"]);
});

test("self-hosted base path is preserved on v2 reads", async t => {
  const requests = await fixture(t, [{ data: [observation("root")], meta: {} }]);
  state.config = { ...state.config!, host: state.config!.host + "/langfuse/" };
  const result = await createServiceEvidencePort().traces({ ...interval, limit: 2 });
  assert.equal(result.complete, true);
  assert.equal(requests[0].pathname, "/langfuse/api/public/v2/observations");
});

test("missing roots with conflicting session IDs cannot invent a session join", async t => {
  await fixture(t, [{ data: [
    { ...observation("a", "trace-1", "root"), sessionId: "session-a" },
    { ...observation("b", "trace-1", "root"), sessionId: "session-b" },
  ], meta: {} }]);
  const result = await createServiceEvidencePort().traces({ ...interval, limit: 4 });
  assert.equal(result.complete, false);
  assert.equal(Object.hasOwn(result.items[0], "sessionId"), false);
  assert.ok(result.gaps.some(gap => gap.code === "conflicting-trace-context"));
});

test("one cursor query cannot mix projects after configuration changes", async t => {
  const requests = await fixture(t, [
    { data: [observation("o1")], meta: { cursor: "next" } },
    { data: [observation("o2")], meta: {} },
  ], count => {
    if (count === 1) state.config = { ...state.config!, host: state.config!.host + "/other-project" };
  });
  const result = await createServiceEvidencePort().observations({ ...interval, traceId: "trace-1", limit: 4, pageSize: 1 });
  assert.equal(result.complete, true);
  assert.deepEqual(requests.map(url => url.pathname), ["/api/public/v2/observations", "/api/public/v2/observations"]);
});


for (const startTime of [undefined, null, "not-a-time", "2026-10-01", "2026-10-01T12:00:00", "2026-02-30T12:00:00Z"]) {
  test(`a root with invalid time ${String(startTime)} is incomplete evidence`, async t => {
    await fixture(t, [{ data: [{ ...observation("root"), startTime }], meta: {} }]);
    const result = await createServiceEvidencePort().traces({ ...interval, limit: 2 });
    assert.equal(result.complete, false);
    assert.equal(Object.hasOwn(result.items[0], "timestamp"), false);
    assert.ok(result.gaps.some(gap => gap.code === "root-time-unavailable"));
  });
}

test("timezone-aware root timestamps preserve their exact value", async t => {
  const startTime = "2026-10-01T12:00:00.123+01:00";
  await fixture(t, [{ data: [{ ...observation("root"), startTime }], meta: {} }]);
  const result = await createServiceEvidencePort().traces({ ...interval, limit: 2 });
  assert.equal(result.complete, true);
  assert.equal(result.items[0].timestamp, startTime);
});


test("score readers stop empty nonterminal pages without spinning on alternating cursors", async t => {
  const requests = await fixture(t, [
    { data: [], meta: { cursor: "a" } },
    { data: [], meta: { cursor: "b" } },
    { data: [], meta: {} },
  ]);
  const result = await createServiceEvidencePort().scores({ ...interval, sessionId: "session-test", limit: 1 });
  assert.equal(result.complete, false);
  assert.equal(requests.length, 1);
  assert.equal(result.nextCursor, "a");
  assert.ok(result.gaps.some(gap => gap.code === "incomplete-response"));
});

test("score readers detect non-adjacent cursor cycles", async t => {
  const requests = await fixture(t, [
    { data: [{ id: "s1" }], meta: { cursor: "a" } },
    { data: [{ id: "s2" }], meta: { cursor: "b" } },
    { data: [{ id: "s3" }], meta: { cursor: "a" } },
    { data: [], meta: {} },
  ]);
  const result = await createServiceEvidencePort().scores({ ...interval, sessionId: "session-test", limit: 5, pageSize: 1 });
  assert.equal(result.complete, false);
  assert.equal(requests.length, 3);
  assert.ok(result.gaps.some(gap => gap.code === "non-advancing-cursor"));
});

test("one score query cannot switch projects between cursor pages", async t => {
  const requests = await fixture(t, [
    { data: [{ id: "s1" }], meta: { cursor: "a" } },
    { data: [{ id: "s2" }], meta: {} },
  ], count => {
    if (count === 1) state.config = { ...state.config!, host: state.config!.host + "/other-project" };
  });
  const result = await createServiceEvidencePort().scores({ ...interval, sessionId: "session-test", limit: 2, pageSize: 1 });
  assert.equal(result.complete, true);
  assert.deepEqual(requests.map(url => url.pathname), ["/api/public/v3/scores", "/api/public/v3/scores"]);
});
