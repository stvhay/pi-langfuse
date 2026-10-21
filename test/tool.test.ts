import test from "node:test";
import assert from "node:assert/strict";

import { createCapturePolicy, type EnvLike } from "../src/capture-policy.ts";
import { finishToolObservation, startToolObservation } from "../src/handlers/tool.ts";
import { __setRuntimeForTest } from "../src/langfuse.ts";
import { DEFAULT_LIMITS, type PayloadLimits } from "../src/limits.ts";
import { clearAllSessionStates, setCurrentSession, state } from "../src/state.ts";
import type {
  AgentState,
  LangfuseObservation,
  LangfuseRuntime,
  ObservationUpdate,
} from "../src/types.ts";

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
    traceId: "fake-trace",
    generationSeq: 0,
    activeGenerations: new Map(),
    generationOrder: [],
    activeTools: new Map(),
    providerMetadataByRequest: new Map(),
  };
}

function setup(env: EnvLike = {}, limits: PayloadLimits = DEFAULT_LIMITS) {
  clearAllSessionStates();
  setCurrentSession("tool-test");

  const root = new FakeObservation();
  state.config = {
    publicKey: "pk-lf-test",
    secretKey: "sk-lf-test",
    host: "https://example.com",
    capturePolicy: createCapturePolicy(env),
    limits,
  };
  state.agentState = makeAgentState(root);

  const runtime: LangfuseRuntime = {
    startObservation: () => new FakeObservation(),
    propagateAttributes: (_params, fn) => fn(),
    scoreClient: {},
  };
  __setRuntimeForTest(runtime);
  return root;
}

function metadata(observation: FakeObservation): Record<string, unknown> {
  return observation.body?.metadata ?? {};
}

test("disabled tool capture reports unavailable byte metadata without payload or count", async () => {
  const root = setup({ LANGFUSE_PRIVACY_PRESET: "metadata-only" });

  await startToolObservation({
    toolCallId: "call-1",
    toolName: "bash",
    input: "private command",
  });

  const tool = root.children[0];
  assert.equal(tool?.body?.input, undefined);
  assert.deepEqual(metadata(tool), {
    toolName: "bash",
    toolCallId: "call-1",
    parentToolCallId: undefined,
    toolPayloadBytesVersion: 1,
    inputCaptureState: "redacted",
    inputBytesState: "unavailable",
  });
});

test("byte metadata opt-in counts bounded UTF-8 before disabled capture replacement", async () => {
  const root = setup({
    LANGFUSE_PRIVACY_PRESET: "metadata-only",
    LANGFUSE_CAPTURE_TOOL_IO_BYTES: "true",
  });

  await startToolObservation({
    toolCallId: "call-1",
    toolName: "read",
    input: "🙂",
  });

  const tool = root.children[0];
  assert.equal(tool?.body?.input, undefined);
  assert.equal(metadata(tool).inputCaptureState, "redacted");
  assert.equal(metadata(tool).inputBytesState, "available");
  assert.equal(metadata(tool).inputBytes, new TextEncoder().encode(JSON.stringify("🙂", null, 2)).length);
});

test("missing tool input is absent instead of marker-sized", async () => {
  const root = setup();

  await startToolObservation({ toolCallId: "call-1", toolName: "read" });

  const tool = root.children[0];
  assert.equal(tool?.body?.input, undefined);
  assert.equal(metadata(tool).inputCaptureState, "absent");
  assert.equal(metadata(tool).inputBytesState, "absent");
  assert.equal("inputBytes" in metadata(tool), false);
});

test("cyclic tool input reports bounded truncation", async () => {
  const root = setup();
  const input: Record<string, unknown> = { name: "root" };
  input.self = input;

  await startToolObservation({ toolCallId: "call-1", toolName: "inspect", input });

  const tool = root.children[0];
  assert.equal(metadata(tool).inputCaptureState, "captured");
  assert.equal(metadata(tool).inputBytesState, "truncated");
  assert.equal(typeof metadata(tool).inputBytes, "number");
  assert.deepEqual(tool?.body?.input, { name: "root", self: "[circular]" });
});

test("unserializable tool input reports unknown without dropping observation", async () => {
  const root = setup();
  const input = Object.defineProperty({}, "value", {
    enumerable: true,
    get() {
      throw new Error("private getter failure");
    },
  });

  await startToolObservation({ toolCallId: "call-1", toolName: "inspect", input });

  const tool = root.children[0];
  assert.equal(root.children.length, 1);
  assert.equal(tool?.body?.input, "[unserializable object]");
  assert.equal(metadata(tool).inputCaptureState, "unknown");
  assert.equal(metadata(tool).inputBytesState, "unknown");
  assert.equal("inputBytes" in metadata(tool), false);
});

test("oversized media metadata counts only bounded representation", async () => {
  const limits = { ...DEFAULT_LIMITS, maxToolPayload: 16 };
  const root = setup({}, limits);

  await startToolObservation({
    toolCallId: "call-1",
    toolName: "image",
    input: { type: "image", data: "x".repeat(100) },
  });

  const tool = root.children[0];
  assert.equal(metadata(tool).inputBytesState, "truncated");
  assert.ok(Number(metadata(tool).inputBytes) <= 16 + "... [truncated]".length);
  assert.doesNotMatch(JSON.stringify(tool?.body?.input), /x{50}/);
});

test("captured truncated payload keeps truncation state when byte count is disabled", async () => {
  const limits = { ...DEFAULT_LIMITS, maxToolPayload: 16 };
  const root = setup({ LANGFUSE_CAPTURE_TOOL_IO_BYTES: "false" }, limits);

  await startToolObservation({
    toolCallId: "call-1",
    toolName: "read",
    input: "x".repeat(100),
  });

  const tool = root.children[0];
  assert.equal(metadata(tool).inputCaptureState, "captured");
  assert.equal(metadata(tool).inputBytesState, "truncated");
  assert.equal("inputBytes" in metadata(tool), false);
});

test("captured tool output reports bounded UTF-8 bytes", async () => {
  const root = setup();

  await startToolObservation({
    toolCallId: "call-1",
    toolName: "read",
    input: "path",
  });
  await finishToolObservation({
    toolCallId: "call-1",
    toolName: "read",
    output: "é",
  });

  const update = root.children[0]?.updates.at(-1);
  assert.equal(update?.output, "é");
  assert.equal(update?.metadata?.outputCaptureState, "captured");
  assert.equal(update?.metadata?.outputBytesState, "available");
  assert.equal(
    update?.metadata?.outputBytes,
    new TextEncoder().encode(JSON.stringify("é", null, 2)).length,
  );
});

test("disabled error capture keeps payload and status message private", async () => {
  const root = setup({ LANGFUSE_PRIVACY_PRESET: "metadata-only" });

  await startToolObservation({
    toolCallId: "call-1",
    toolName: "bash",
    input: "private command",
  });
  await finishToolObservation({
    toolCallId: "call-1",
    toolName: "bash",
    isError: true,
    error: "private error details",
  });

  const update = root.children[0]?.updates.at(-1);
  assert.equal(update?.output, undefined);
  assert.equal(update?.statusMessage, "Tool execution failed");
  assert.equal(update?.metadata?.outputCaptureState, "redacted");
  assert.equal(update?.metadata?.outputBytesState, "unavailable");
  assert.equal("outputBytes" in (update?.metadata ?? {}), false);
  assert.doesNotMatch(JSON.stringify(update), /private/);
  __setRuntimeForTest(null);
});
