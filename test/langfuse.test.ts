import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import { once } from "node:events";
import { fileURLToPath } from "node:url";

import {
  __setRuntimeForTest,
  ensureOtelContextManager,
  forceShutdownRuntime,
  getRuntime,
  sendScore,
} from "../src/langfuse.ts";
import { state } from "../src/state.ts";
import type { LangfuseRuntime } from "../src/types.js";
import { shapePayload } from "../src/utils.ts";

import { TracerProvider as BasicTracerProvider } from "@opentelemetry/sdk-trace";
import { LangfuseSpanProcessor } from "@langfuse/otel";
import * as tracing from "@langfuse/tracing";
import { context, trace } from "@opentelemetry/api";
import { AsyncLocalStorageContextManager as AsyncHooksContextManager } from "@opentelemetry/context-async-hooks";

const TEST_MEDIA = "data:image/png;base64,aGVsbG8=";
const PARAMETERIZED_MEDIA = "data:image/png;charset=utf-8;base64,aGVsbG8=";
const SECRET_TYPE_MEDIA = "data:image/AKIA1234567890ABCDEF;base64,aGVsbG8=";
const PATH_TYPE_MEDIA = "data:image//Users/alice;base64,aGVsbG8=";
const TEST_MEDIA_REFERENCE = "@@@langfuseMedia:type=image/png|id=LPJNul-wow4m6Dsqxbninh|source=base64_data_uri@@@";

function never(): Promise<void> {
  return new Promise(() => {});
}

function createTestRuntime(overrides: Partial<LangfuseRuntime> = {}): LangfuseRuntime {
  return {
    startObservation: (() => {
      throw new Error("not used");
    }) as LangfuseRuntime["startObservation"],
    propagateAttributes: (() => {
      throw new Error("not used");
    }) as LangfuseRuntime["propagateAttributes"],
    ...overrides,
  };
}

async function disposeTestRuntime(runtime: LangfuseRuntime) {
  const scoreRuntime = runtime as LangfuseRuntime & {
    scoreFlushStopped?: boolean;
    scoreFlushTimer?: NodeJS.Timeout;
    scoreFlushController?: AbortController;
    scoreFlushPromise?: Promise<void>;
  };
  scoreRuntime.scoreFlushStopped = true;
  if (scoreRuntime.scoreFlushTimer) {
    clearTimeout(scoreRuntime.scoreFlushTimer);
  }
  scoreRuntime.scoreFlushController?.abort();
  await scoreRuntime.scoreFlushPromise;
  __setRuntimeForTest(null);
}

test("registers OTel context propagation for Langfuse trace attributes", async () => {
  const disabledManagers: string[] = [];
  let fakeSetCalls = 0;
  const fakeContextApi = {
    setGlobalContextManager(_manager: { enable(): unknown; disable(): void }) {
      fakeSetCalls += 1;
      return false;
    },
  };
  class FakeAsyncHooksContextManager {
    enable() {
      return this;
    }
    disable() {
      disabledManagers.push("candidate");
    }
  }

  assert.equal(ensureOtelContextManager(fakeContextApi, FakeAsyncHooksContextManager), false);
  assert.equal(ensureOtelContextManager(fakeContextApi, FakeAsyncHooksContextManager), false);
  assert.equal(fakeSetCalls, 2);
  assert.deepEqual(disabledManagers, ["candidate", "candidate"]);

  ensureOtelContextManager(context, AsyncHooksContextManager);
  const callsAfterRegistration = fakeSetCalls;
  assert.equal(ensureOtelContextManager(fakeContextApi, FakeAsyncHooksContextManager), true);
  assert.equal(fakeSetCalls, callsAfterRegistration);

  const exportedSpans: Array<{ attributes: Record<string, unknown> }> = [];
  const exporter = {
    export(spans: Array<{ attributes: Record<string, unknown> }>, callback: (result: { code: number }) => void) {
      exportedSpans.push(...spans);
      callback({ code: 0 });
    },
    shutdown: async () => {},
    forceFlush: async () => {},
  };
  const spanProcessor = new LangfuseSpanProcessor({
    publicKey: "pk_test",
    secretKey: "sk_test",
    baseUrl: "http://localhost",
    exporter,
  });
  const tracerProvider = new BasicTracerProvider({ spanProcessors: [spanProcessor] });
  const previousProvider = tracing.getLangfuseTracerProvider();

  try {
    tracing.setLangfuseTracerProvider(tracerProvider);
    tracing.propagateAttributes({ sessionId: "test-session", traceName: "pi-agent" }, () => {
      const observation = tracing.startObservation("pi-agent", { input: "hello" }, { asType: "agent" });
      observation.end();
    });
    await tracerProvider.forceFlush();

    assert.equal(exportedSpans.length, 1);
    assert.equal(exportedSpans[0].attributes["session.id"], "test-session");
    assert.equal(exportedSpans[0].attributes["langfuse.trace.name"], "pi-agent");
    assert.equal(exportedSpans[0].attributes["langfuse.observation.type"], "agent");
  } finally {
    tracing.setLangfuseTracerProvider(previousProvider);
    await tracerProvider.shutdown();
  }
});

test("Langfuse OTel extracts whole and embedded media after finite shaping", async () => {
  const exportedSpans: Array<{ attributes: Record<string, unknown> }> = [];
  const exporter = {
    export(spans: Array<{ attributes: Record<string, unknown> }>, callback: (result: { code: number }) => void) {
      exportedSpans.push(...spans);
      callback({ code: 0 });
    },
    shutdown: async () => {},
    forceFlush: async () => {},
  };
  const spanProcessor = new LangfuseSpanProcessor({
    publicKey: "pk_test",
    secretKey: "sk_test",
    baseUrl: "http://localhost",
    exporter,
  });
  (spanProcessor as any).apiClient.media.getUploadUrl = async () => ({ mediaId: "already-uploaded" });
  const tracerProvider = new BasicTracerProvider({ spanProcessors: [spanProcessor] });
  const previousProvider = tracing.getLangfuseTracerProvider();

  try {
    tracing.setLangfuseTracerProvider(tracerProvider);
    const input = shapePayload(
      {
        image: TEST_MEDIA,
        embedded: `prefix ${TEST_MEDIA} suffix`,
        parameterized: PARAMETERIZED_MEDIA,
        secretType: SECRET_TYPE_MEDIA,
        pathType: PATH_TYPE_MEDIA,
      },
      { maxString: 16, preserveMedia: true },
    );
    const observation = tracing.startObservation("media-generation", { input }, { asType: "generation" });
    observation.end();
    await tracerProvider.forceFlush();

    const persisted = JSON.stringify(exportedSpans[0]?.attributes);
    assert.equal(persisted.split(TEST_MEDIA_REFERENCE).length, 3);
    assert.equal(persisted.match(/\[malformed media data URI\]/g)?.length, 3);
    assert.doesNotMatch(persisted, /data:|;base64,|aGVsbG8=|AKIA1234567890ABCDEF|\/Users\/alice/);
  } finally {
    tracing.setLangfuseTracerProvider(previousProvider);
    await tracerProvider.shutdown();
  }
});

test("runtime keeps raw media only on the transient OTel path", async () => {
  const previousConfig = state.config;
  let testRuntime: LangfuseRuntime | undefined;

  try {
    state.config = {
      publicKey: "pk_test",
      secretKey: "sk_test",
      host: "http://127.0.0.1:1",
    };
    testRuntime = await getRuntime();
    const input = shapePayload(
      {
        image: TEST_MEDIA,
        embedded: `prefix ${TEST_MEDIA} suffix`,
        parameterized: PARAMETERIZED_MEDIA,
      },
      { maxString: 16, preserveMedia: true },
    );
    const observation = testRuntime.startObservation(
      "media-generation",
      { input, model: TEST_MEDIA },
      { asType: "generation" },
    );

    const otelInput = String((observation as any).otelSpan.attributes["langfuse.observation.input"]);
    assert.equal("restFallback" in testRuntime, false);
    assert.ok(otelInput.includes(TEST_MEDIA));
    assert.match(otelInput, /\[malformed media data URI\]/);
    assert.doesNotMatch(otelInput, /charset=utf-8/);
  } finally {
    __setRuntimeForTest(null);
    testRuntime?.clearTracerProvider?.();
    state.config = previousConfig;
  }
});

test("force shutdown does not hang when OTel shutdown stalls", async () => {
  const runtime = {
    startObservation: (() => {
      throw new Error("not used");
    }) as LangfuseRuntime["startObservation"],
    propagateAttributes: (() => {
      throw new Error("not used");
    }) as LangfuseRuntime["propagateAttributes"],
    tracerProvider: {
      forceFlush: never,
      shutdown: never,
    },
    clearTracerProvider: () => {},
  } satisfies LangfuseRuntime;

  const originalWarn = console.warn;
  const originalLog = console.log;
  console.warn = () => {};
  console.log = () => {};

  try {
    __setRuntimeForTest(runtime, 50);

    const result = await Promise.race([
      forceShutdownRuntime().then(() => "resolved"),
      new Promise<"timed-out">((resolve) => setTimeout(() => resolve("timed-out"), 500)),
    ]);

    assert.equal(result, "resolved");
  } finally {
    __setRuntimeForTest(null);
    console.warn = originalWarn;
    console.log = originalLog;
  }
});

test("force shutdown applies one total deadline to stalled telemetry operations", async () => {
  const runtime = {
    startObservation: (() => {
      throw new Error("not used");
    }) as LangfuseRuntime["startObservation"],
    propagateAttributes: (() => {
      throw new Error("not used");
    }) as LangfuseRuntime["propagateAttributes"],
    tracerProvider: {
      forceFlush: never,
      shutdown: never,
    },
    clearTracerProvider: () => {},
  } satisfies LangfuseRuntime;

  const originalWarn = console.warn;
  const originalLog = console.log;
  console.warn = () => {};
  console.log = () => {};

  try {
    __setRuntimeForTest(runtime, 50);
    const startedAt = performance.now();
    await forceShutdownRuntime();

    assert.ok(performance.now() - startedAt < 125);
  } finally {
    __setRuntimeForTest(null);
    console.warn = originalWarn;
    console.log = originalLog;
  }
});

test("shutdown completes primary cleanup without visibility polling", async () => {
  const calls: string[] = [];
  const originalFetch = globalThis.fetch;
  const runtime = createTestRuntime({
    tracerProvider: {
      forceFlush: async () => { calls.push("otel-flush"); },
      shutdown: async () => { calls.push("tracer-shutdown"); },
    },
    runtimeConfig: {
      publicKey: "pk-test",
      secretKey: "sk-test",
      host: "https://example.com",
    },
  });

  globalThis.fetch = (async () => {
    calls.push("unexpected-network");
    throw new Error("No legacy request is permitted");
  }) as typeof fetch;

  try {
    __setRuntimeForTest(runtime, 200);
    await forceShutdownRuntime();

    assert.deepEqual(calls, [
      "otel-flush",
      "tracer-shutdown",
    ]);
  } finally {
    __setRuntimeForTest(null);
    globalThis.fetch = originalFetch;
  }
});

test("shutdown continues after a primary cleanup step fails", async () => {
  const calls: string[] = [];
  const originalWarn = console.warn;
  const warnings: unknown[][] = [];
  const runtime = createTestRuntime({
    tracerProvider: {
      forceFlush: async () => {
        calls.push("otel-flush");
        throw new Error("OTel flush failed");
      },
      shutdown: async () => { calls.push("tracer-shutdown"); },
    },
  });
  console.warn = (...args: unknown[]) => warnings.push(args);

  try {
    __setRuntimeForTest(runtime, 200);
    await forceShutdownRuntime();

    assert.deepEqual(calls, [
      "otel-flush",
      "tracer-shutdown",
    ]);
    assert.equal(warnings.length, 1);
  } finally {
    __setRuntimeForTest(null);
    console.warn = originalWarn;
  }
});

test("runtime preserves the configured Langfuse OTel request timeout", async () => {
  const previousTimeout = process.env.LANGFUSE_TIMEOUT;
  const previousConfig = state.config;
  let requestCount = 0;
  const server = createServer((request) => {
    requestCount++;
    request.resume(); // Deliberately never respond: exercise real transport timeout.
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");

  try {
    process.env.LANGFUSE_TIMEOUT = "0.05";
    state.config = {
      publicKey: "pk_test",
      secretKey: "sk_test",
      host: "http://127.0.0.1:1",
    };

    state.config.host = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    const runtime = await getRuntime();
    tracing.startObservation("request-timeout").end();
    const started = performance.now();
    await assert.rejects(runtime.tracerProvider!.forceFlush!());
    assert.equal(requestCount, 1);
    assert.ok(performance.now() - started < 1_500, "configured timeout must beat the 5-second default");
  } finally {
    await forceShutdownRuntime();
    server.closeAllConnections();
    await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
    state.config = previousConfig;
    if (previousTimeout === undefined) {
      delete process.env.LANGFUSE_TIMEOUT;
    } else {
      process.env.LANGFUSE_TIMEOUT = previousTimeout;
    }
  }
});

test("runtime reuses native OpenTelemetry resource environment overrides", async () => {
  const previousServiceName = process.env.OTEL_SERVICE_NAME;
  const previousResourceAttributes = process.env.OTEL_RESOURCE_ATTRIBUTES;
  const previousConfig = state.config;

  try {
    process.env.OTEL_SERVICE_NAME = "pi-source-test";
    process.env.OTEL_RESOURCE_ATTRIBUTES = "service.version=1.2.3,vcs.repository.name=public-repo";
    state.config = {
      publicKey: "pk_test",
      secretKey: "sk_test",
      host: "http://127.0.0.1:1",
    };

    const runtime = await getRuntime();
    const attributes = (runtime.tracerProvider as any)._resource.attributes;

    assert.equal(attributes["service.name"], "pi-source-test");
    assert.equal(attributes["service.version"], "1.2.3");
    assert.equal(attributes["vcs.repository.name"], "public-repo");
  } finally {
    await forceShutdownRuntime();
    state.config = previousConfig;
    if (previousServiceName === undefined) {
      delete process.env.OTEL_SERVICE_NAME;
    } else {
      process.env.OTEL_SERVICE_NAME = previousServiceName;
    }
    if (previousResourceAttributes === undefined) {
      delete process.env.OTEL_RESOURCE_ATTRIBUTES;
    } else {
      process.env.OTEL_RESOURCE_ATTRIBUTES = previousResourceAttributes;
    }
  }
});

test("buffered scores inherit the Langfuse tracing environment", async () => {
  const previousEnvironment = process.env.LANGFUSE_TRACING_ENVIRONMENT;
  const previousConfig = state.config;
  const runtime = createTestRuntime({ pendingScores: [] });

  try {
    process.env.LANGFUSE_TRACING_ENVIRONMENT = "production";
    state.config = {
      publicKey: "pk_test",
      secretKey: "sk_test",
      host: "http://localhost",
    };
    __setRuntimeForTest(runtime);

    await sendScore("turn_count", 1, { traceId: "trace-1" });

    assert.equal(runtime.pendingScores?.[0]?.environment, "production");
  } finally {
    __setRuntimeForTest(null);
    state.config = previousConfig;
    if (previousEnvironment === undefined) {
      delete process.env.LANGFUSE_TRACING_ENVIRONMENT;
    } else {
      process.env.LANGFUSE_TRACING_ENVIRONMENT = previousEnvironment;
    }
  }
});

test("score buffer drops new scores when the queue reaches capacity", async () => {
  const score = {
    name: "turn_count",
    value: 1,
    dataType: "NUMERIC" as const,
  };
  const runtime = createTestRuntime({
    pendingScores: Array(100_000).fill(score),
  });
  const previousConfig = state.config;
  const originalWarn = console.warn;
  const warnings: unknown[][] = [];
  console.warn = (...args: unknown[]) => warnings.push(args);

  try {
    state.config = {
      publicKey: "pk_test",
      secretKey: "sk_test",
      host: "http://localhost",
    };
    __setRuntimeForTest(runtime);

    await sendScore("turn_count", 2);

    assert.equal(runtime.pendingScores?.length, 100_000);
    assert.match(String(warnings[0]?.[0]), /queue is full/i);
  } finally {
    await disposeTestRuntime(runtime);
    state.config = previousConfig;
    console.warn = originalWarn;
  }
});

test("score threshold starts one flush and removes a successful batch", async () => {
  let requests = 0;
  const originalFetch = globalThis.fetch;
  const previousConfig = state.config;
  const runtime = createTestRuntime({
    pendingScores: [],
    scoreFlushAt: 2,
    scoreFlushIntervalMs: 60_000,
    scoreRequestTimeoutMs: 1_000,
    runtimeConfig: {
      publicKey: "pk_test",
      secretKey: "sk_test",
      host: "https://example.com",
    },
  });
  globalThis.fetch = (async () => {
    requests += 1;
    return new Response(JSON.stringify({ message: "Accepted" }), { status: 202 });
  }) as typeof fetch;

  try {
    state.config = { ...runtime.runtimeConfig! };
    __setRuntimeForTest(runtime);

    await sendScore("turn_count", 1);
    await sendScore("tool_call_count", 2);
    await (runtime as any).scoreFlushPromise;

    assert.equal(requests, 1);
    assert.deepEqual(runtime.pendingScores, []);
  } finally {
    await disposeTestRuntime(runtime);
    state.config = previousConfig;
    globalThis.fetch = originalFetch;
  }
});

test("score timer is unrefed and periodically flushes", async () => {
  let requests = 0;
  const originalFetch = globalThis.fetch;
  const previousConfig = state.config;
  const runtime = createTestRuntime({
    pendingScores: [],
    scoreFlushAt: 10,
    scoreFlushIntervalMs: 5,
    scoreRequestTimeoutMs: 1_000,
    runtimeConfig: {
      publicKey: "pk_test",
      secretKey: "sk_test",
      host: "https://example.com",
    },
  });
  globalThis.fetch = (async () => {
    requests += 1;
    return new Response(JSON.stringify({ message: "Accepted" }), { status: 202 });
  }) as typeof fetch;

  try {
    state.config = { ...runtime.runtimeConfig! };
    __setRuntimeForTest(runtime);

    await sendScore("turn_count", 1);

    assert.equal((runtime as any).scoreFlushTimer?.hasRef(), false);
    await new Promise((resolve) => setTimeout(resolve, 25));
    assert.equal(requests, 1);
  } finally {
    await disposeTestRuntime(runtime);
    state.config = previousConfig;
    globalThis.fetch = originalFetch;
  }
});

test("failed score ingestion keeps the batch queued", async () => {
  let requests = 0;
  const originalFetch = globalThis.fetch;
  const previousConfig = state.config;
  const originalWarn = console.warn;
  const runtime = createTestRuntime({
    pendingScores: [],
    scoreFlushAt: 1,
    scoreFlushIntervalMs: 60_000,
    scoreRequestTimeoutMs: 1_000,
    runtimeConfig: {
      publicKey: "pk_test",
      secretKey: "sk_test",
      host: "https://example.com",
    },
  });
  globalThis.fetch = (async () => {
    requests += 1;
    return new Response("Gateway Timeout", { status: 504 });
  }) as typeof fetch;
  console.warn = () => {};

  try {
    state.config = { ...runtime.runtimeConfig! };
    __setRuntimeForTest(runtime);

    await sendScore("turn_count", 1);
    await (runtime as any).scoreFlushPromise;

    assert.equal(requests, 1);
    assert.equal(runtime.pendingScores?.length, 1);
  } finally {
    await disposeTestRuntime(runtime);
    state.config = previousConfig;
    globalThis.fetch = originalFetch;
    console.warn = originalWarn;
  }
});

test("shutdown aborts an active score request and retries with a stable score ID", async () => {
  let calls = 0;
  let firstRequestAborted = false;
  const scoreIds: unknown[] = [];
  const timestamps: unknown[] = [];
  const originalFetch = globalThis.fetch;
  const previousConfig = state.config;
  const runtime = createTestRuntime({
    pendingScores: [],
    scoreFlushAt: 1,
    scoreFlushIntervalMs: 60_000,
    scoreRequestTimeoutMs: 60_000,
    runtimeConfig: {
      publicKey: "pk_test",
      secretKey: "sk_test",
      host: "https://example.com",
    },
  });
  globalThis.fetch = ((_input, init) => {
    calls += 1;
    const request = JSON.parse(String(init?.body)) as Array<{ id?: unknown; timestamp?: unknown }>;
    scoreIds.push(request[0]?.id);
    timestamps.push(request[0]?.timestamp);
    if (calls === 1) {
      return new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => {
          firstRequestAborted = true;
          reject(new DOMException("Aborted", "AbortError"));
        }, { once: true });
      });
    }
    return Promise.resolve(
      new Response(JSON.stringify({ message: "Accepted" }), { status: 202 }),
    );
  }) as typeof fetch;

  try {
    state.config = { ...runtime.runtimeConfig! };
    __setRuntimeForTest(runtime, 200);

    await sendScore("turn_count", 1);
    await forceShutdownRuntime();

    assert.equal(firstRequestAborted, true);
    assert.equal(calls, 2);
    assert.equal(typeof scoreIds[0], "string");
    assert.deepEqual(scoreIds, [scoreIds[0], scoreIds[0]]);
    assert.equal(typeof timestamps[0], "string");
    assert.deepEqual(timestamps, [timestamps[0], timestamps[0]]);
    assert.deepEqual(runtime.pendingScores, []);
  } finally {
    await disposeTestRuntime(runtime);
    state.config = previousConfig;
    globalThis.fetch = originalFetch;
  }
});


test("split score retries preserve IDs and timestamps without replaying accepted prefixes", async () => {
  const requestBatches: Array<Array<{ id: string; timestamp: string }>> = [];
  const originalFetch = globalThis.fetch;
  const originalWarn = console.warn;
  const previousConfig = state.config;
  const runtime = createTestRuntime({
    pendingScores: Array.from({ length: 100 }, (_, index) => ({
      name: `score-${index}-${"x".repeat(40_000)}`,
      value: index,
      traceId: "trace-1",
    })),
    runtimeConfig: {
      publicKey: "pk-test",
      secretKey: "sk-test",
      host: "https://example.com",
    },
  });
  globalThis.fetch = (async (_input, init) => {
    const body = JSON.parse(String(init?.body)) as Array<{ id: string; timestamp: string }>;
    requestBatches.push(body);
    if (requestBatches.length === 2) {
      return new Response("temporary failure", { status: 503 });
    }
    return new Response(JSON.stringify({ accepted: body.length, rejected: 0, errors: [] }), { status: 207 });
  }) as typeof fetch;
  console.warn = () => {};

  try {
    state.config = { ...runtime.runtimeConfig! };
    __setRuntimeForTest(runtime, 5_000);
    await forceShutdownRuntime();
    assert.equal(runtime.pendingScores?.length, 100 - requestBatches[0].length);

    __setRuntimeForTest(runtime, 5_000);
    await forceShutdownRuntime();

    assert.equal(requestBatches.length, 3);
    assert.equal(new Set(requestBatches.slice(0, 2).flat().map(score => score.id)).size, 100);
    assert.deepEqual(requestBatches[1], requestBatches[2]);
    assert.deepEqual(runtime.pendingScores, []);
  } finally {
    await disposeTestRuntime(runtime);
    state.config = previousConfig;
    globalThis.fetch = originalFetch;
    console.warn = originalWarn;
  }
});

test("shutdown sends queued scores before a stalled OTel flush", async () => {
  const calls: string[] = [];
  const originalFetch = globalThis.fetch;
  const previousConfig = state.config;
  const runtime = createTestRuntime({
    pendingScores: [],
    scoreFlushAt: 10,
    scoreFlushIntervalMs: 60_000,
    scoreRequestTimeoutMs: 1_000,
    runtimeConfig: {
      publicKey: "pk_test",
      secretKey: "sk_test",
      host: "https://example.com",
    },
    tracerProvider: {
      forceFlush: async () => {
        calls.push("otel");
        await never();
      },
    },
  });
  globalThis.fetch = (async () => {
    calls.push("score");
    return new Response(JSON.stringify({ message: "Accepted" }), { status: 202 });
  }) as typeof fetch;

  try {
    state.config = { ...runtime.runtimeConfig! };
    __setRuntimeForTest(runtime, 50);

    await sendScore("turn_count", 1, { traceId: "trace-1" });
    await forceShutdownRuntime();

    assert.deepEqual(calls, ["score", "otel"]);
    assert.deepEqual(runtime.pendingScores, []);
  } finally {
    await disposeTestRuntime(runtime);
    state.config = previousConfig;
    globalThis.fetch = originalFetch;
  }
});

test("shutdown score delivery uses PI_LANGFUSE_SCORE_SHUTDOWN_TIMEOUT", async () => {
  const originalFetch = globalThis.fetch;
  const previousConfig = state.config;
  const previousTimeout = process.env.PI_LANGFUSE_SCORE_SHUTDOWN_TIMEOUT;
  const runtime = createTestRuntime({
    pendingScores: [{ name: "turn_count", value: 1, traceId: "trace-1" }],
    runtimeConfig: {
      publicKey: "pk_test",
      secretKey: "sk_test",
      host: "https://example.com",
    },
  });
  let aborted = false;
  globalThis.fetch = ((_input, init) => new Promise<Response>((_resolve, reject) => {
    init?.signal?.addEventListener("abort", () => {
      aborted = true;
      reject(new DOMException("Aborted", "AbortError"));
    }, { once: true });
  })) as typeof fetch;
  process.env.PI_LANGFUSE_SCORE_SHUTDOWN_TIMEOUT = "0.01";

  try {
    state.config = { ...runtime.runtimeConfig! };
    __setRuntimeForTest(runtime, 1_000);
    const startedAt = Date.now();

    await forceShutdownRuntime();

    assert.equal(aborted, true);
    assert.equal(runtime.pendingScores?.length, 1);
    assert.ok(Date.now() - startedAt < 250, "score shutdown timeout should not use the 1s runtime deadline");
  } finally {
    await disposeTestRuntime(runtime);
    state.config = previousConfig;
    globalThis.fetch = originalFetch;
    if (previousTimeout === undefined) {
      delete process.env.PI_LANGFUSE_SCORE_SHUTDOWN_TIMEOUT;
    } else {
      process.env.PI_LANGFUSE_SCORE_SHUTDOWN_TIMEOUT = previousTimeout;
    }
  }
});

test("score shutdown timeout bounds a pending fetch that ignores abort", async () => {
  const originalFetch = globalThis.fetch;
  const previousConfig = state.config;
  const previousTimeout = process.env.PI_LANGFUSE_SCORE_SHUTDOWN_TIMEOUT;
  const runtime = createTestRuntime({
    pendingScores: [{ name: "turn_count", value: 1, traceId: "trace-1" }],
    runtimeConfig: {
      publicKey: "pk_test",
      secretKey: "sk_test",
      host: "https://example.com",
    },
  });
  globalThis.fetch = (() => new Promise<Response>(() => {})) as typeof fetch;
  process.env.PI_LANGFUSE_SCORE_SHUTDOWN_TIMEOUT = "0.02";

  try {
    state.config = { ...runtime.runtimeConfig! };
    __setRuntimeForTest(runtime, 1_000);

    const result = await new Promise<"resolved" | "timed-out">((resolve) => {
      const timeout = setTimeout(() => resolve("timed-out"), 250);
      void forceShutdownRuntime().then(() => {
        clearTimeout(timeout);
        resolve("resolved");
      });
    });

    assert.equal(result, "resolved");
    assert.equal(runtime.pendingScores?.length, 1);
  } finally {
    await disposeTestRuntime(runtime);
    state.config = previousConfig;
    globalThis.fetch = originalFetch;
    if (previousTimeout === undefined) {
      delete process.env.PI_LANGFUSE_SCORE_SHUTDOWN_TIMEOUT;
    } else {
      process.env.PI_LANGFUSE_SCORE_SHUTDOWN_TIMEOUT = previousTimeout;
    }
  }
});

test("scores below the flush threshold are buffered without a network request", async () => {
  const originalFetch = globalThis.fetch;
  let requests = 0;
  globalThis.fetch = async () => {
    requests++;
    throw new Error("unexpected immediate score request");
  };
  const runtime = {
    startObservation: (() => {
      throw new Error("not used");
    }) as LangfuseRuntime["startObservation"],
    propagateAttributes: (() => {
      throw new Error("not used");
    }) as LangfuseRuntime["propagateAttributes"],
    pendingScores: [],
  } satisfies LangfuseRuntime;
  const previousConfig = state.config;

  try {
    state.config = { publicKey: "pk_test", secretKey: "sk_test", host: "http://localhost" };
    __setRuntimeForTest(runtime);

    await sendScore("turn_count", 1, { traceId: "trace-1" });

    assert.equal(requests, 0);
    assert.deepEqual(runtime.pendingScores, [{
      name: "turn_count",
      value: 1,
      dataType: "NUMERIC",
      traceId: "trace-1",
      observationId: undefined,
      sessionId: undefined,
    }]);
  } finally {
    __setRuntimeForTest(null);
    state.config = previousConfig;
    globalThis.fetch = originalFetch;
  }
});

test("score flush uses the runtime's original config after global config is cleared", async () => {
  const requests: Array<{ url: string; authorization: string | null }> = [];
  const runtime = {
    startObservation: (() => {
      throw new Error("not used");
    }) as LangfuseRuntime["startObservation"],
    propagateAttributes: (() => {
      throw new Error("not used");
    }) as LangfuseRuntime["propagateAttributes"],
    runtimeConfig: {
      publicKey: "pk-old",
      secretKey: "sk-old",
      host: "https://old.example.com",
    },
    pendingScores: [{
      name: "turn_count",
      value: 1,
      dataType: "NUMERIC" as const,
      traceId: "trace-1",
    }],
  } satisfies LangfuseRuntime;

  const originalFetch = globalThis.fetch;
  const previousConfig = state.config;
  globalThis.fetch = (async (input, init) => {
    const headers = new Headers(init?.headers);
    requests.push({
      url: String(input),
      authorization: headers.get("Authorization"),
    });
    return new Response(JSON.stringify({ message: "Accepted" }), {
      status: 202,
      headers: { "Content-Type": "application/json" },
    });
  }) as typeof fetch;

  try {
    state.config = null;
    __setRuntimeForTest(runtime, 200);

    await forceShutdownRuntime();

    assert.deepEqual(requests, [{
      url: "https://old.example.com/api/public/scores",
      authorization: `Basic ${Buffer.from("pk-old:sk-old").toString("base64")}`,
    }]);
  } finally {
    __setRuntimeForTest(null);
    state.config = previousConfig;
    globalThis.fetch = originalFetch;
  }
});

test("score flush reports partial rejection without reflecting server error details", async () => {
  const runtime = {
    startObservation: (() => {
      throw new Error("not used");
    }) as LangfuseRuntime["startObservation"],
    propagateAttributes: (() => {
      throw new Error("not used");
    }) as LangfuseRuntime["propagateAttributes"],
    runtimeConfig: {
      publicKey: "pk-test",
      secretKey: "sk-test",
      host: "https://example.com",
    },
    pendingScores: [{
      name: "turn_count",
      value: 1,
      dataType: "NUMERIC" as const,
      traceId: "trace-1",
    }],
  } satisfies LangfuseRuntime;

  const originalFetch = globalThis.fetch;
  const originalWarn = console.warn;
  const warnings: unknown[][] = [];
  globalThis.fetch = (async () => new Response(JSON.stringify({
    accepted: 0, rejected: 1,
    errors: [{ message: "private-server-error" }],
  }), {
    status: 207,
    headers: { "Content-Type": "application/json" },
  })) as typeof fetch;
  console.warn = (...args: unknown[]) => warnings.push(args);

  try {
    __setRuntimeForTest(runtime, 200);
    await forceShutdownRuntime();

    assert.equal(warnings.length, 1);
    assert.match(String(warnings[0][0]), /delivery failed/i);
    assert.match(String(warnings[0][1]), /rejected/i);
    assert.doesNotMatch(String(warnings[0]), /private-server-error/);
  } finally {
    __setRuntimeForTest(null);
    globalThis.fetch = originalFetch;
    console.warn = originalWarn;
  }
});

test("shutdown aborts stalled score HTTP work so a child process exits", async () => {
  const fixture = fileURLToPath(new URL("./fixtures/stalled-shutdown-child.ts", import.meta.url));
  const child = spawn(process.execPath, ["--import", "tsx", fixture], {
    cwd: process.cwd(),
    stdio: "ignore",
  });

  const result = await new Promise<{ code: number | null; timedOut: boolean }>((resolve) => {
    const timeout = setTimeout(() => {
      child.kill();
      resolve({ code: null, timedOut: true });
    }, 750);
    child.once("exit", (code) => {
      clearTimeout(timeout);
      resolve({ code, timedOut: false });
    });
  });

  assert.deepEqual(result, { code: 0, timedOut: false });
});

test("child observations inherit every propagated trace attribute so v4 filters see them", async () => {
  const previousConfig = state.config;
  const sessionId = "01a05f0e-6ae6-714b-beb0-85eca447879a";

  try {
    ensureOtelContextManager(context, AsyncHooksContextManager);
    state.config = {
      publicKey: "pk_test",
      secretKey: "sk_test",
      host: "http://127.0.0.1:1",
    };

    const runtime = await getRuntime();
    const attributesOf = (observation: unknown) =>
      (observation as { otelSpan?: { attributes?: Record<string, unknown> } })?.otelSpan?.attributes ?? {};

    // Mirrors handlers/agent.ts: only the root is created inside the callback.
    const root: any = runtime.propagateAttributes(
      {
        sessionId,
        userId: "user-1",
        traceName: "pi-agent",
        version: "1.5.16",
        tags: ["pi", "cli"],
        metadata: { model: "claude-sonnet-4", provider: "anthropic", attempt: 3,
          enabled: true, nested: { key: "value" }, jsonText: '{"quoted":true}' },
      },
      () => runtime.startObservation("pi-agent", { input: "hi" }, { asType: "agent" } as any),
    );
    // Observation-level metadata is per span and must not travel to children.
    root.update({ metadata: { systemPrompt: "You are Pi." } });
    // Every later span is created from a separate event handler, outside it.
    const turn: any = root.startObservation("turn", {}, { asType: "span" });
    const generation: any = turn.startObservation("llm-generation", {}, { asType: "generation" });
    const tool: any = turn.startObservation("bash", {}, { asType: "tool" });

    for (const [name, observation] of [
      ["pi-agent", root],
      ["turn", turn],
      ["llm-generation", generation],
      ["bash", tool],
    ] as const) {
      const attributes = attributesOf(observation);
      assert.equal(attributes["session.id"], sessionId, `${name} must carry session.id`);
      assert.equal(attributes["user.id"], "user-1", `${name} must carry user.id`);
      assert.equal(attributes["langfuse.trace.name"], "pi-agent", `${name} must carry langfuse.trace.name`);
      assert.equal(attributes["langfuse.version"], "1.5.16", `${name} must carry langfuse.version`);
      assert.deepEqual(attributes["langfuse.trace.tags"], ["pi", "cli"], `${name} must carry langfuse.trace.tags`);
      // SDK v6 JSON-encodes metadata values exactly once on every span.
      for (const [key, expected] of Object.entries({ model: "claude-sonnet-4", provider: "anthropic",
        attempt: 3, enabled: true, nested: { key: "value" }, jsonText: '{"quoted":true}' })) {
        assert.deepEqual(JSON.parse(attributes[`langfuse.trace.metadata.${key}`] as string), expected,
          `${name} must preserve decoded trace metadata ${key}`);
      }
    }

    for (const observation of [turn, generation, tool]) {
      assert.equal(attributesOf(observation)["langfuse.observation.metadata.systemPrompt"], undefined);
    }

    for (const observation of [tool, generation, turn, root]) observation.end();
  } finally {
    await forceShutdownRuntime();
    state.config = previousConfig;
  }
});

test("child observations inherit from their parent only, not from the ambient OTel context", async () => {
  const previousConfig = state.config;
  const sessionId = "01a05f0e-6ae6-714b-beb0-85eca447879a";

  try {
    ensureOtelContextManager(context, AsyncHooksContextManager);
    state.config = {
      publicKey: "pk_test",
      secretKey: "sk_test",
      host: "http://127.0.0.1:1",
    };

    const runtime = await getRuntime();
    const attributesOf = (observation: unknown) =>
      (observation as { otelSpan?: { attributes?: Record<string, unknown> } })?.otelSpan?.attributes ?? {};

    const root: any = runtime.propagateAttributes(
      {
        sessionId,
        traceName: "pi-agent",
        version: "1.5.16",
        tags: ["pi"],
        metadata: { model: "claude-sonnet-4" },
      },
      () => runtime.startObservation("pi-agent", { input: "hi" }, { asType: "agent" } as any),
    );

    // A foreign scope is active when the child is created: another
    // instrumentation propagating its own attributes with its own span
    // active. `propagateAttributes` merges tags and metadata with the active
    // context and stamps the active span, so without a clean context the
    // child would pick up the stranger's attributes and the stranger span
    // would be stamped with ours.
    const stranger: any = tracing.startObservation("stranger");
    const turn: any = tracing.propagateAttributes(
      {
        sessionId: "ambient-session",
        userId: "ambient-user",
        traceName: "ambient-trace",
        version: "9.9.9",
        tags: ["ambient"],
        metadata: { model: "ambient-model", intruder: "yes" },
      },
      () =>
        context.with(trace.setSpan(context.active(), stranger.otelSpan), () =>
          root.startObservation("turn", {}, { asType: "span" }),
        ),
    );

    const attributes = attributesOf(turn);
    assert.equal(attributes["session.id"], sessionId);
    assert.equal(attributes["user.id"], undefined, "user.id must not leak in from the ambient context");
    assert.equal(attributes["langfuse.trace.name"], "pi-agent");
    assert.equal(attributes["langfuse.version"], "1.5.16");
    assert.deepEqual(attributes["langfuse.trace.tags"], ["pi"], "tags must not be merged with the ambient context");
    assert.equal(JSON.parse(attributes["langfuse.trace.metadata.model"] as string), "claude-sonnet-4");
    assert.equal(
      attributes["langfuse.trace.metadata.intruder"],
      undefined,
      "metadata must not be merged with the ambient context",
    );

    // The explicit parent still wins over the active span.
    assert.equal(turn.otelSpan.parentSpanContext?.spanId, root.otelSpan.spanContext().spanId);
    assert.equal(turn.otelSpan.spanContext().traceId, root.otelSpan.spanContext().traceId);

    // And the stranger span is left alone.
    const strangerAttributes = attributesOf(stranger);
    assert.equal(strangerAttributes["session.id"], undefined, "stranger span must not be stamped with our session");
    assert.equal(strangerAttributes["langfuse.trace.name"], undefined);

    // A child created with nothing to inherit is not stamped from the ambient context either.
    const bare: any = runtime.startObservation("bare", {}, { asType: "agent" } as any);
    const bareChild: any = tracing.propagateAttributes(
      { sessionId: "ambient-session", metadata: { intruder: "yes" } },
      () => bare.startObservation("turn", {}, { asType: "span" }),
    );
    assert.equal(attributesOf(bareChild)["session.id"], undefined);
    assert.equal(attributesOf(bareChild)["langfuse.trace.metadata.intruder"], undefined);

    for (const observation of [bareChild, bare, turn, stranger, root]) observation.end();
  } finally {
    await forceShutdownRuntime();
    state.config = previousConfig;
  }
});

test("child observations without a known session are left unstamped", async () => {
  const previousConfig = state.config;

  try {
    state.config = {
      publicKey: "pk_test",
      secretKey: "sk_test",
      host: "http://127.0.0.1:1",
    };

    const runtime = await getRuntime();
    const root: any = runtime.startObservation("pi-agent", {}, { asType: "agent" } as any);
    const turn: any = root.startObservation("turn", {}, { asType: "span" });

    assert.equal(turn?.otelSpan?.attributes?.["session.id"], undefined);

    turn.end();
    root.end();
  } finally {
    await forceShutdownRuntime();
    state.config = previousConfig;
  }
});
