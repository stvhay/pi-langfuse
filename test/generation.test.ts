import test from "node:test";
import assert from "node:assert/strict";

import { createCapturePolicy, type CapturePolicy } from "../src/capture-policy.ts";
import {
  finishGenerationFromMessage,
  startGeneration,
  updateGenerationMetadata,
} from "../src/handlers/generation.ts";
import { DEFAULT_LIMITS, type PayloadLimits } from "../src/limits.ts";
import {
  clearAllSessionStates,
  setCurrentSession,
  state,
} from "../src/state.ts";
import type { AgentState, LangfuseObservation, ObservationUpdate } from "../src/types.js";

class FakeObservation implements LangfuseObservation {
  id = "fake-observation";
  traceId = "fake-trace";
  updates: Array<ObservationUpdate | undefined> = [];
  children: FakeObservation[] = [];
  ended = false;

  constructor(public body?: ObservationUpdate) {}

  update(body?: ObservationUpdate): LangfuseObservation {
    this.updates.push(body);
    return this;
  }

  end(body?: ObservationUpdate): void {
    if (body) {
      this.updates.push(body);
    }
    this.ended = true;
  }

  startObservation(_name: string, body?: ObservationUpdate): LangfuseObservation {
    const child = new FakeObservation(body);
    this.children.push(child);
    return child;
  }
}

function makeAgentState(root: LangfuseObservation): AgentState {
  return {
    root,
    generationSeq: 0,
    activeGenerations: new Map(),
    generationOrder: [],
    activeTools: new Map(),
    providerMetadataByRequest: new Map(),
  };
}

const TEST_MEDIA = "data:image/png;base64,aGVsbG8=";
const PARAMETERIZED_MEDIA = "data:image/png;charset=utf-8;base64,aGVsbG8=";

async function recordGeneration(
  event: Record<string, unknown>,
  options: {
    limits?: PayloadLimits;
    policy?: CapturePolicy;
    response?: Record<string, unknown>;
  } = {},
): Promise<FakeObservation | undefined> {
  const previousConfig = state.config;
  try {
    clearAllSessionStates();
    setCurrentSession("generation-media-test");
    state.config = {
      publicKey: "pk",
      secretKey: "sk",
      host: "http://localhost",
      capturePolicy: options.policy ?? createCapturePolicy({ LANGFUSE_PRIVACY_PRESET: "full-debug" }),
      limits: options.limits ?? DEFAULT_LIMITS,
    };

    const root = new FakeObservation();
    state.agentState = makeAgentState(root);
    await startGeneration({ requestId: "request-1", ...event });
    if (options.response) {
      updateGenerationMetadata({ requestId: "request-1", ...options.response });
    }
    return root.children[0];
  } finally {
    clearAllSessionStates();
    state.config = previousConfig;
  }
}

test("startGeneration preserves a whole valid media data URI through a finite string cap", async () => {
  const generation = await recordGeneration(
    { payload: { image: TEST_MEDIA, prompt: "p".repeat(100) } },
    { limits: { ...DEFAULT_LIMITS, maxString: 16 } },
  );
  const input = generation?.body?.input as Record<string, unknown>;

  assert.equal(input.image, TEST_MEDIA);
  assert.equal(input.prompt, `${"p".repeat(16)}... [truncated]`);
});

test("startGeneration preserves embedded media while redacting and bounding surrounding text", async () => {
  const maxString = 32;
  const generation = await recordGeneration(
    {
      payload: {
        embedded: `Bearer ghp_abcdefghijklmnopqrstuvwxyz123456 ${"p".repeat(100)} ${TEST_MEDIA} /Users/bob/${"s".repeat(100)}`,
      },
    },
    { limits: { ...DEFAULT_LIMITS, maxString } },
  );
  const embedded = String((generation?.body?.input as Record<string, unknown>).embedded);

  assert.ok(embedded.includes(TEST_MEDIA));
  assert.match(embedded, /\[REDACTED_SECRET\]/);
  assert.match(embedded, /\[PATH_HASH:[a-f0-9]{12}\]/);
  assert.doesNotMatch(embedded, /ghp_|\/Users\/bob/);
  assert.ok(embedded.length <= TEST_MEDIA.length + 2 * (maxString + "... [truncated]".length));
});

test("startGeneration replaces malformed media with a bounded marker", async () => {
  const generation = await recordGeneration(
    { payload: { image: `data:image/png;base64,${"A".repeat(100)}!` } },
    { limits: { ...DEFAULT_LIMITS, maxString: 16 } },
  );
  const image = String((generation?.body?.input as Record<string, unknown>).image);

  assert.equal(image, "[malformed media data URI]");
  assert.doesNotMatch(image, /data:|A{16}/);
});

test("startGeneration rejects parameterized media before the OTel path", async () => {
  const generation = await recordGeneration(
    { payload: { image: PARAMETERIZED_MEDIA } },
    { limits: { ...DEFAULT_LIMITS, maxString: 16 } },
  );
  const image = String((generation?.body?.input as Record<string, unknown>).image);

  assert.equal(image, "[malformed media data URI]");
  assert.doesNotMatch(image, /data:|base64|aGVsbG8/);
});

test("startGeneration replaces truncation-damaged media candidates", async () => {
  const generation = await recordGeneration({
    payload: { image: "prefix data:image/png;base64,aGV... [truncated] suffix" },
  });
  const image = String((generation?.body?.input as Record<string, unknown>).image);

  assert.match(image, /\[malformed media data URI\]/);
  assert.doesNotMatch(image, /data:image|aGV/);
  assert.ok(image.length < 100);
});

test("capture-disabled generation input cannot leak media through model parameters", async () => {
  const generation = await recordGeneration(
    { payload: { image: TEST_MEDIA, reasoning_effort: TEST_MEDIA } },
    { policy: createCapturePolicy({ LANGFUSE_PRIVACY_PRESET: "metadata-only" }) },
  );
  const persisted = JSON.stringify(generation?.body);

  assert.equal(generation?.body?.input, undefined);
  assert.doesNotMatch(persisted, /data:image\/png;base64|aGVsbG8=/);
  assert.match(persisted, /media data URI omitted/);
});

test("startGeneration rejects parameterized media in model parameters", async () => {
  const generation = await recordGeneration({ payload: { reasoning_effort: `prefix ${PARAMETERIZED_MEDIA} suffix` } });
  const parameter = String(generation?.body?.modelParameters?.reasoning_effort);

  assert.equal(parameter, "prefix [malformed media data URI] suffix");
  assert.doesNotMatch(parameter, /data:image|base64|aGVsbG8/);
});

test("startGeneration rejects parameterized media in metadata", async () => {
  const generation = await recordGeneration({
    payload: { prompt: "hello" },
    url: `prefix ${PARAMETERIZED_MEDIA} suffix`,
  });
  const url = String(generation?.body?.metadata?.url);

  assert.equal(url, "prefix [malformed media data URI] suffix");
  assert.doesNotMatch(url, /data:image|base64|aGVsbG8/);
});

test("generation errors reject parameterized media from status messages", async () => {
  const generation = await recordGeneration(
    { payload: { prompt: "hello" } },
    { response: { error: `provider rejected ${PARAMETERIZED_MEDIA}` } },
  );
  const statusMessage = String(generation?.updates.at(-1)?.statusMessage);

  assert.equal(statusMessage, "provider rejected [malformed media data URI]");
  assert.doesNotMatch(statusMessage, /data:image|base64|aGVsbG8/);
});

test("startGeneration parses serialized input before preserving media", async () => {
  const generation = await recordGeneration(
    { payload: JSON.stringify({ image: TEST_MEDIA, prompt: "p".repeat(100) }) },
    { limits: { ...DEFAULT_LIMITS, maxString: 16 } },
  );
  const input = generation?.body?.input as Record<string, unknown>;

  assert.equal(input.image, TEST_MEDIA);
  assert.equal(input.prompt, `${"p".repeat(16)}... [truncated]`);
});

test("startGeneration includes modelParameters extracted from provider payload", async () => {
  clearAllSessionStates();
  setCurrentSession("generation-test");

  const root = new FakeObservation();
  state.agentState = makeAgentState(root);

  await startGeneration({
    requestId: "request-1",
    payload: {
      model: "gpt-test",
      temperature: 0.2,
      top_p: 0.9,
      max_tokens: 1024,
      stop: ["\n"],
    },
  });

  assert.equal(root.children.length, 1);
  assert.deepEqual(root.children[0]?.body?.modelParameters, {
    temperature: 0.2,
    top_p: 0.9,
    max_tokens: 1024,
  });
});

test("finishGenerationFromMessage preserves modelParameters on update from event payload", async () => {
  clearAllSessionStates();
  setCurrentSession("generation-test");

  const root = new FakeObservation();
  state.agentState = makeAgentState(root);

  await startGeneration({
    requestId: "request-1",
    payload: {
      temperature: 0.3,
      reasoning_effort: "high",
    },
  });

  await finishGenerationFromMessage({
    message: {
      role: "assistant",
      content: "done",
    },
    payload: {
      temperature: 0.3,
      reasoning_effort: "high",
    },
  });

  const child = root.children[0];
  assert.deepEqual(child?.updates.at(-1)?.modelParameters, {
    temperature: 0.3,
    reasoning_effort: "high",
  });
  assert.equal(child?.ended, true);
});

test("generation metadata links the request to system/tool state and reports cache efficiency", async () => {
  clearAllSessionStates();
  setCurrentSession("generation-state-test");

  const root = new FakeObservation();
  state.agentState = {
    ...makeAgentState(root),
    promptStateHash: "sha256:prompt",
    toolStateHash: "sha256:tools",
    systemStateSequence: 2,
    activeToolCount: 3,
    systemStateChangeCount: 1,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    uncachedInputTokens: 0,
    attemptCount: 1,
  };

  await startGeneration({
    requestId: "request-state",
    payload: { additional_tools: [{ name: "write" }] },
  });
  await finishGenerationFromMessage({
    message: {
      role: "assistant",
      content: "done",
      usage: { input: 20, output: 4, cacheRead: 80, cacheWrite: 10, totalTokens: 114 },
    },
  });

  const child = root.children[0];
  assert.equal(child?.body?.metadata?.promptStateHash, "sha256:prompt");
  assert.equal(child?.body?.metadata?.toolUpdateTransport, "openai-additional-tools");
  assert.equal(child?.body?.metadata?.cachePreservationExpected, true);
  assert.equal(child?.updates.at(-1)?.metadata?.cacheHitRatio, 0.8);
  assert.equal(state.agentState.cacheReadTokens, 80);
  assert.equal(state.agentState.uncachedInputTokens, 20);
});
