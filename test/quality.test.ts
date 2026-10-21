import test, { afterEach } from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";

import {
  createObservationCapturePort,
  createServiceEvidencePort,
} from "../src/quality.ts";
import { createCapturePolicy } from "../src/capture-policy.ts";
import { __setRuntimeForTest } from "../src/langfuse.ts";
import { clearAllSessionStates, state } from "../src/state.ts";
import type {
  LangfuseObservation,
  LangfuseRuntime,
  ObservationUpdate,
} from "../src/types.ts";

const originalFetch = globalThis.fetch;

class FakeObservation implements LangfuseObservation {
  id = "observation-1";
  traceId = "trace-1";
  endCalls = 0;
  updates: Array<ObservationUpdate | undefined> = [];

  constructor(
    public body?: ObservationUpdate,
    private readonly endError?: Error,
  ) {}

  update(body?: ObservationUpdate): LangfuseObservation {
    this.updates.push(body);
    return this;
  }

  end(): void {
    this.endCalls++;
    if (this.endError) throw this.endError;
  }
}

afterEach(() => {
  globalThis.fetch = originalFetch;
  __setRuntimeForTest(null);
  clearAllSessionStates();
  state.config = null;
});

function configure(policy = createCapturePolicy({})) {
  state.config = {
    publicKey: "pk-test",
    secretKey: "sk-test",
    host: "https://langfuse.example",
    capturePolicy: policy,
  };
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

test("package exposes the public quality subpath and factories", async () => {
  const packageJson = JSON.parse(await readFile(new URL("../package.json", import.meta.url), "utf8"));

  assert.deepEqual(packageJson.exports, {
    ".": "./index.ts",
    "./quality": "./src/quality.ts",
  });

  const quality = await import("pi-langfuse/quality");
  assert.equal(typeof quality.createObservationCapturePort, "function");
  assert.equal(typeof quality.createServiceEvidencePort, "function");
});

test("capture redacts once, propagates session, and completes buffered delivery", async () => {
  configure();
  const observation = new FakeObservation();
  const propagated: Array<Record<string, unknown>> = [];
  let flushCalls = 0;
  const runtime: LangfuseRuntime = {
    startObservation: (_name, body) => {
      observation.body = body;
      return observation;
    },
    propagateAttributes: (attributes, fn) => {
      propagated.push(attributes);
      return fn();
    },
    scoreClient: {},
    tracerProvider: { forceFlush: async () => { flushCalls++; } },
  };
  __setRuntimeForTest(runtime);

  const result = await createObservationCapturePort().capture({
    name: "interactive-result",
    input: { path: "/Users/alice/private-input", keep: "input" },
    output: "/Users/alice/private-output",
    metadata: { path: "/Users/alice/private-metadata", keep: "metadata" },
    level: "DEFAULT",
    sessionId: "session-1",
    delivery: "buffered",
  });

  assert.deepEqual(propagated, [{ sessionId: "session-1", traceName: "interactive-result" }]);
  assert.match(String((observation.body?.input as Record<string, unknown>).path), /^\[PATH_HASH:[a-f0-9]{12}\]$/);
  assert.match(String(observation.body?.output), /^\[PATH_HASH:[a-f0-9]{12}\]$/);
  assert.match(String(observation.body?.metadata?.path), /^\[PATH_HASH:[a-f0-9]{12}\]$/);
  assert.equal((observation.body?.input as Record<string, unknown>).keep, "input");
  assert.equal(observation.body?.metadata?.keep, "metadata");
  assert.equal(observation.body?.level, "DEFAULT");
  assert.equal(observation.endCalls, 1);
  assert.equal(flushCalls, 0);
  assert.deepEqual(result, {
    status: "complete",
    complete: true,
    observationId: "observation-1",
    traceId: "trace-1",
    gaps: [],
  });
  assert.doesNotMatch(JSON.stringify(result), /private|\/Users\/alice/);
});

test("capture reports end and flush failures without retrying lifecycle work", async () => {
  configure();
  const ending = new FakeObservation(undefined, new Error("end failed"));
  __setRuntimeForTest({
    startObservation: () => ending,
    propagateAttributes: (_attributes, fn) => fn(),
    scoreClient: {},
  });

  const endResult = await createObservationCapturePort().capture({
    name: "result",
    delivery: "buffered",
  });

  assert.equal(ending.endCalls, 1);
  assert.equal(endResult.status, "partial");
  assert.equal(endResult.complete, false);
  assert.deepEqual(endResult.gaps, [{ scope: "capture", code: "end-failed" }]);

  const flushed = new FakeObservation();
  __setRuntimeForTest({
    startObservation: () => flushed,
    propagateAttributes: (_attributes, fn) => fn(),
    scoreClient: {},
    tracerProvider: { forceFlush: async () => { throw new Error("flush failed"); } },
  });

  const flushResult = await createObservationCapturePort().capture({
    name: "result",
    delivery: "flush",
  });

  assert.equal(flushed.endCalls, 1);
  assert.equal(flushResult.status, "partial");
  assert.deepEqual(flushResult.gaps, [{ scope: "export", code: "flush-failed" }]);
});

test("capture validates requests and returns explicit configuration or abort gaps", async () => {
  await assert.rejects(
    createObservationCapturePort().capture({ name: "", delivery: "buffered" }),
    /name/i,
  );

  const unavailable = await createObservationCapturePort().capture({
    name: "result",
    delivery: "buffered",
  });
  assert.deepEqual(unavailable, {
    status: "unavailable",
    complete: false,
    gaps: [{ scope: "capture", code: "config-unavailable" }],
  });

  configure();
  const controller = new AbortController();
  controller.abort();
  const aborted = await createObservationCapturePort().capture({
    name: "result",
    delivery: "flush",
    signal: controller.signal,
  });
  assert.equal(aborted.complete, false);
  assert.deepEqual(aborted.gaps, [{ scope: "export", code: "aborted" }]);
});

test("capture flushes successfully and reports unavailable exporters or starts", async () => {
  configure();
  const flushed = new FakeObservation();
  let flushCalls = 0;
  __setRuntimeForTest({
    startObservation: () => flushed,
    propagateAttributes: (_attributes, fn) => fn(),
    scoreClient: {},
    tracerProvider: { forceFlush: async () => { flushCalls++; } },
  });
  const complete = await createObservationCapturePort().capture({ name: "result", delivery: "flush" });
  assert.equal(complete.complete, true);
  assert.equal(flushCalls, 1);
  assert.equal(flushed.endCalls, 1);

  const unflushed = new FakeObservation();
  __setRuntimeForTest({
    startObservation: () => unflushed,
    propagateAttributes: (_attributes, fn) => fn(),
    scoreClient: {},
  });
  const unavailable = await createObservationCapturePort().capture({ name: "result", delivery: "flush" });
  assert.equal(unavailable.status, "partial");
  assert.deepEqual(unavailable.gaps, [{ scope: "export", code: "flush-unavailable" }]);

  __setRuntimeForTest({
    startObservation: () => { throw new Error("start failed"); },
    propagateAttributes: (_attributes, fn) => fn(),
    scoreClient: {},
  });
  const failedStart = await createObservationCapturePort().capture({ name: "result", delivery: "buffered" });
  assert.equal(failedStart.status, "unavailable");
  assert.deepEqual(failedStart.gaps, [{ scope: "capture", code: "start-failed" }]);
});

test("capture policy omits disabled bodies and an in-flight flush abort returns a gap", async () => {
  configure(createCapturePolicy({ LANGFUSE_PRIVACY_PRESET: "metadata-only" }));
  const observation = new FakeObservation();
  let flushStarted!: () => void;
  const started = new Promise<void>((resolve) => { flushStarted = resolve; });
  __setRuntimeForTest({
    startObservation: (_name, body) => {
      observation.body = body;
      return observation;
    },
    propagateAttributes: (_attributes, fn) => fn(),
    scoreClient: {},
    tracerProvider: {
      forceFlush: () => {
        flushStarted();
        return new Promise<void>(() => {});
      },
    },
  });

  const controller = new AbortController();
  const pending = createObservationCapturePort().capture({
    name: "result",
    input: "private input",
    output: "private output",
    metadata: { kind: "quality" },
    delivery: "flush",
    signal: controller.signal,
  });
  await started;
  controller.abort();
  const result = await pending;

  assert.equal(observation.body?.input, undefined);
  assert.equal(observation.body?.output, undefined);
  assert.deepEqual(observation.body?.metadata, { kind: "quality" });
  assert.equal(observation.endCalls, 1);
  assert.equal(result.status, "partial");
  assert.deepEqual(result.gaps, [{ scope: "export", code: "aborted" }]);
});

test("trace reads stop at service end and report stable pagination evidence", async () => {
  configure();
  const urls: string[] = [];
  globalThis.fetch = (async (input) => {
    const url = String(input);
    urls.push(url);
    const page = new URL(url).searchParams.get("page");
    return page === "1"
      ? jsonResponse({ data: [{ id: "t1" }, { id: "t2" }], meta: { totalItems: 3, totalPages: 2 } })
      : jsonResponse({ data: [{ id: "t3" }], meta: { totalItems: 3, totalPages: 2 } });
  }) as typeof fetch;

  const result = await createServiceEvidencePort().traces({
    fromTimestamp: "2026-08-01T00:00:00Z",
    toTimestamp: "2026-08-02T00:00:00Z",
    limit: 4,
    pageSize: 2,
  });

  assert.deepEqual(result, {
    items: [{ id: "t1" }, { id: "t2" }, { id: "t3" }],
    requestedLimit: 4,
    appliedLimit: 4,
    totalAvailable: 3,
    complete: true,
    gaps: [],
  });
  assert.equal(urls.length, 2);
  assert.match(urls[0], /fromTimestamp=2026-08-01T00%3A00%3A00Z/);
});

test("trace and observation limits stay bounded and expose continuation gaps", async () => {
  configure();
  const urls: string[] = [];
  globalThis.fetch = (async (input) => {
    urls.push(String(input));
    return jsonResponse({
      data: [{ id: "1" }, { id: "2" }],
      meta: { totalItems: 5, totalPages: 3 },
    });
  }) as typeof fetch;

  const service = createServiceEvidencePort();
  const traces = await service.traces({
    fromTimestamp: "2026-08-01T00:00:00Z",
    toTimestamp: "2026-08-02T00:00:00Z",
    limit: 2,
  });
  assert.equal(traces.items.length, 2);
  assert.equal(traces.complete, false);
  assert.equal(traces.nextCursor, "page:2");
  assert.deepEqual(traces.gaps, [{ scope: "traces", code: "limit-reached" }]);

  const observations = await service.observations({
    fromTimestamp: "2026-08-01T00:00:00Z",
    toTimestamp: "2026-08-02T00:00:00Z",
    traceId: "trace-1",
    limit: 2,
  });
  assert.equal(observations.items.length, 2);
  assert.deepEqual(observations.gaps, [{ scope: "observations", code: "limit-reached" }]);
  assert.match(urls.at(-1) ?? "", /traceId=trace-1/);
  assert.match(urls.at(-1) ?? "", /fromStartTime=2026-08-01T00%3A00%3A00Z/);
  assert.doesNotMatch(urls.at(-1) ?? "", /fromTimestamp=/);
});

test("score reads follow advancing cursors and keep requested filters", async () => {
  configure();
  const urls: string[] = [];
  globalThis.fetch = (async (input) => {
    const url = String(input);
    urls.push(url);
    return new URL(url).searchParams.has("cursor")
      ? jsonResponse({ data: [{ id: "s3" }], meta: {} })
      : jsonResponse({ data: [{ id: "s1" }, { id: "s2" }], meta: { cursor: "next" } });
  }) as typeof fetch;

  const result = await createServiceEvidencePort().scores({
    fromTimestamp: "2026-08-01T00:00:00Z",
    toTimestamp: "2026-08-02T00:00:00Z",
    traceId: "trace-1",
    name: "quality",
    limit: 4,
    pageSize: 2,
  });

  assert.equal(result.complete, true);
  assert.deepEqual(result.items, [{ id: "s1" }, { id: "s2" }, { id: "s3" }]);
  assert.deepEqual(result.gaps, []);
  assert.match(urls[0], /traceId=trace-1/);
  assert.match(urls[0], /name=quality/);
  assert.match(urls[1], /cursor=next/);
});

test("annotation reads bound every collection and prove component completeness", async () => {
  configure();
  const urls: string[] = [];
  globalThis.fetch = (async (input) => {
    const url = String(input);
    urls.push(url);
    if (url.endsWith("/api/public/annotation-queues/queue-1")) {
      return jsonResponse({ id: "queue-1", scoreConfigIds: ["config-1"] });
    }
    if (url.includes("/annotation-queues/queue-1/items")) {
      return jsonResponse({ data: [{ id: "item-1" }], meta: { totalItems: 1, totalPages: 1 } });
    }
    if (url.includes("/api/public/v3/scores")) {
      return jsonResponse({ data: [{ id: "score-1" }], meta: {} });
    }
    if (url.endsWith("/api/public/score-configs/config-1")) {
      return jsonResponse({ id: "config-1" });
    }
    return jsonResponse({}, 404);
  }) as typeof fetch;

  const result = await createServiceEvidencePort().annotations({ queueId: "queue-1", limit: 3 });

  assert.deepEqual(result.queue, { id: "queue-1", scoreConfigIds: ["config-1"] });
  assert.deepEqual(result.items, [{ id: "item-1" }]);
  assert.deepEqual(result.scores, [{ id: "score-1" }]);
  assert.deepEqual(result.scoreConfigs, [{ id: "config-1" }]);
  assert.deepEqual(result.completeness, {
    queue: true,
    items: true,
    scores: true,
    scoreConfigs: true,
  });
  assert.equal(result.complete, true);
  assert.deepEqual(result.gaps, []);
  assert.ok(urls.every((url) => url.startsWith("https://langfuse.example/")));
});

test("service failures and aborts are explicit results, while invalid bounds reject", async () => {
  configure();
  globalThis.fetch = (async () => jsonResponse({ message: "unavailable" }, 503)) as typeof fetch;

  const failed = await createServiceEvidencePort().traces({
    fromTimestamp: "2026-08-01T00:00:00Z",
    toTimestamp: "2026-08-02T00:00:00Z",
    limit: 2,
  });
  assert.deepEqual(failed.items, []);
  assert.equal(failed.complete, false);
  assert.deepEqual(failed.gaps, [{ scope: "traces", code: "request-failed" }]);

  await assert.rejects(
    createServiceEvidencePort().scores({
      fromTimestamp: "2026-08-02T00:00:00Z",
      toTimestamp: "2026-08-01T00:00:00Z",
      limit: 1,
    }),
    /filter|interval/i,
  );

  const controller = new AbortController();
  controller.abort();
  const aborted = await createServiceEvidencePort().observations({
    fromTimestamp: "2026-08-01T00:00:00Z",
    toTimestamp: "2026-08-02T00:00:00Z",
    traceId: "trace-1",
    limit: 1,
    signal: controller.signal,
  });
  assert.deepEqual(aborted.gaps, [{ scope: "observations", code: "aborted" }]);
});

test("page reads reject unstable metadata and service rows beyond the applied limit", async () => {
  configure();
  let request = 0;
  globalThis.fetch = (async () => {
    request++;
    return request === 1
      ? jsonResponse({ data: [{ id: "1" }, { id: "2" }], meta: { totalItems: 3, totalPages: 3 } })
      : jsonResponse({ data: [{ id: "3" }], meta: { totalItems: 3, totalPages: 1 } });
  }) as typeof fetch;

  const unstable = await createServiceEvidencePort().traces({
    fromTimestamp: "2026-08-01T00:00:00Z",
    toTimestamp: "2026-08-02T00:00:00Z",
    limit: 4,
    pageSize: 2,
  });
  assert.equal(unstable.complete, false);
  assert.deepEqual(unstable.gaps, [{ scope: "traces", code: "malformed-metadata" }]);

  globalThis.fetch = (async () => jsonResponse({
    data: [{ id: "1" }, { id: "2" }],
    meta: { totalItems: 2, totalPages: 1 },
  })) as typeof fetch;
  const overrun = await createServiceEvidencePort().traces({
    fromTimestamp: "2026-08-01T00:00:00Z",
    toTimestamp: "2026-08-02T00:00:00Z",
    limit: 1,
  });
  assert.deepEqual(overrun.items, [{ id: "1" }]);
  assert.equal(overrun.complete, false);
  assert.deepEqual(overrun.gaps, [{ scope: "traces", code: "limit-reached" }]);
});

test("score cursor completion cannot contradict stable total metadata", async () => {
  configure();
  globalThis.fetch = (async () => jsonResponse({
    data: [{ id: "s1" }, { id: "s2" }],
    meta: { totalItems: 5 },
  })) as typeof fetch;

  const result = await createServiceEvidencePort().scores({
    fromTimestamp: "2026-08-01T00:00:00Z",
    toTimestamp: "2026-08-02T00:00:00Z",
    traceId: "trace-1",
    limit: 4,
  });

  assert.equal(result.complete, false);
  assert.deepEqual(result.gaps, [{ scope: "scores", code: "malformed-metadata" }]);
});

test("annotations do not infer missing score configs or contradictory score totals", async () => {
  configure();
  globalThis.fetch = (async (input) => {
    const url = String(input);
    if (url.endsWith("/api/public/annotation-queues/queue-1")) {
      return jsonResponse({ id: "queue-1" });
    }
    if (url.includes("/annotation-queues/queue-1/items")) {
      return jsonResponse({ data: [], meta: { totalItems: 0, totalPages: 0 } });
    }
    return jsonResponse({ data: [{ id: "score-1" }], meta: { totalItems: 2 } });
  }) as typeof fetch;

  const result = await createServiceEvidencePort().annotations({ queueId: "queue-1", limit: 3 });

  assert.equal(result.completeness.scores, false);
  assert.equal(result.completeness.scoreConfigs, false);
  assert.deepEqual(result.gaps, [
    { scope: "annotations", code: "scores-incomplete" },
    { scope: "annotations", code: "score-configs-unavailable" },
  ]);
  assert.equal(result.complete, false);
});

test("quality port source contains no authority or closeout behavior", async () => {
  const source = await readFile(new URL("../src/quality.ts", import.meta.url), "utf8");

  assert.doesNotMatch(source, /\b(?:Bead|approval|grant|closeout|acceptance decision)\b/i);
  assert.doesNotMatch(source, /\b(?:writeFile|appendFile|unlink|rmSync|spawn|execFile)\b/);
});
