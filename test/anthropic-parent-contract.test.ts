import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { context, propagation, trace } from "@opentelemetry/api";
import { W3CTraceContextPropagator } from "@opentelemetry/core";
import { AsyncLocalStorageContextManager } from "@opentelemetry/context-async-hooks";
import { TracerProvider } from "@opentelemetry/sdk-trace";
import { stream } from "../node_modules/@earendil-works/pi-ai/dist/api/anthropic-messages.js";
import { normalizeContext } from "../node_modules/@earendil-works/pi-ai/dist/utils/transcript.js";

const model = { id: "fixture", name: "fixture", api: "anthropic-messages", provider: "fixture-anthropic",
  baseUrl: "https://offline.invalid", reasoning: false, input: ["text"],
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 10000, maxTokens: 128 };
const transcript = normalizeContext({ systemPrompt: "PRIVATE fixture system prompt",
  messages: [{ role: "user", content: "PRIVATE fixture input", timestamp: 0 }] });

function sseResponse() {
  const events = [
    { type: "message_start", message: { id: "fixture", usage: { input_tokens: 1, output_tokens: 0 } } },
    { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 1 } },
    { type: "message_stop" },
  ];
  return new Response(events.map(event => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(""),
    { status: 200, headers: { "content-type": "text/event-stream" } });
}

async function request(options: Record<string, unknown> = {}) {
  const requests: Request[] = [];
  const fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
    const req = new Request(input, init);
    assert.equal(new URL(req.url).origin, "https://offline.invalid");
    requests.push(req);
    return sseResponse();
  };
  const result = await stream(model, transcript, { apiKey: "offline-fixture", env: {}, ...options, fetch }).result();
  assert.equal(result.stopReason, "stop", result.errorMessage);
  assert.equal(requests.length, 1);
  return requests[0];
}

test("Pi retains API-key wire headers and API version with Anthropic SDK 1", async () => {
  const req = await request();
  assert.equal(req.headers.get("x-api-key"), "offline-fixture");
  assert.equal(req.headers.get("authorization"), null);
  assert.equal(req.headers.get("anthropic-version"), "2023-06-01");
});

test("Pi preserves OAuth and explicit header precedence with Anthropic SDK 1", async () => {
  const oauth = await request({ apiKey: "sk-ant-oat-offline-fixture" });
  assert.equal(oauth.headers.get("authorization"), "Bearer sk-ant-oat-offline-fixture");
  assert.equal(oauth.headers.get("x-api-key"), null);
  const explicit = await request({ apiKey: undefined,
    headers: { Authorization: "Bearer owned-fixture", "Anthropic-Version": "fixture-explicit" } });
  assert.equal(explicit.headers.get("authorization"), "Bearer owned-fixture");
  assert.equal(explicit.headers.get("x-api-key"), null);
  assert.equal(explicit.headers.get("anthropic-version"), "fixture-explicit");
  const suppressed = await request({ headers: { "anthropic-version": null } });
  assert.equal(suppressed.headers.get("anthropic-version"), null);
});

test("Pi disables automatic Anthropic tracing/content and propagation even under capture env", async () => {
  const previous = process.env.ANTHROPIC_OPEN_TELEMETRY_TRACES_CONTENT_MODE;
  process.env.ANTHROPIC_OPEN_TELEMETRY_TRACES_CONTENT_MODE = "content";
  const spans: string[] = [];
  const provider = new TracerProvider({ spanProcessors: [{ onStart() {}, onEnd(span) { spans.push(span.name); },
    async forceFlush() {}, async shutdown() {} }] });
  const manager = new AsyncLocalStorageContextManager().enable();
  assert.ok(context.setGlobalContextManager(manager));
  assert.ok(trace.setGlobalTracerProvider(provider));
  assert.ok(propagation.setGlobalPropagator(new W3CTraceContextPropagator()));
  const parent = provider.getTracer("fixture").startSpan("fixture-parent");
  try {
    const req = await context.with(trace.setSpan(context.active(), parent), () => request());
    assert.equal(req.headers.get("traceparent"), null);
    assert.equal(req.headers.get("tracestate"), null);
    assert.deepEqual(spans, [], "Pi owns telemetry; SDK must not emit duplicate/content spans");
  } finally {
    parent.end();
    trace.disable(); propagation.disable(); context.disable(); manager.disable();
    await provider.shutdown();
    if (previous === undefined) delete process.env.ANTHROPIC_OPEN_TELEMETRY_TRACES_CONTENT_MODE;
    else process.env.ANTHROPIC_OPEN_TELEMETRY_TRACES_CONTENT_MODE = previous;
  }
});


test("Pi federation clones retain token reuse, caller headers and disabled SDK telemetry", async () => {
  const directory = await mkdtemp(join(tmpdir(), "pi-federation-contract-"));
  const identity = join(directory, "identity.jwt");
  await writeFile(identity, "header.payload.signature");
  const env = { ANTHROPIC_FEDERATION_RULE_ID: "offline-rule", ANTHROPIC_ORGANIZATION_ID: "offline-org",
    ANTHROPIC_IDENTITY_TOKEN_FILE: identity };
  const requests: Request[] = [], spans: string[] = [];
  const provider = new TracerProvider({ spanProcessors: [{ onStart() {}, onEnd(span) { spans.push(span.name); },
    async forceFlush() {}, async shutdown() {} }] });
  assert.ok(trace.setGlobalTracerProvider(provider));
  const fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = new Request(input, init); requests.push(request);
    const path = new URL(request.url).pathname;
    if (path === "/v1/oauth/token") return Response.json({ access_token: "offline-federated", expires_in: 3600 });
    assert.equal(path, "/v1/messages");
    return sseResponse();
  };
  try {
    for (let i = 0; i < 3; i++) {
      const result = await stream({ ...model, provider: "anthropic" }, transcript,
        { env, fetch, headers: { "anthropic-version": `fixture-version-${i}` } }).result();
      assert.equal(result.stopReason, "stop", result.errorMessage);
    }
    assert.equal(requests.filter(request => new URL(request.url).pathname === "/v1/oauth/token").length, 1);
    const messages = requests.filter(request => new URL(request.url).pathname === "/v1/messages");
    assert.equal(messages.length, 3);
    for (const [i, request] of messages.entries()) {
      assert.equal(request.headers.get("authorization"), "Bearer offline-federated");
      assert.equal(request.headers.get("anthropic-version"), `fixture-version-${i}`);
    }
    assert.deepEqual(spans, []);
  } finally {
    trace.disable(); await provider.shutdown();
    await rm(directory, { recursive: true, force: true });
  }
});

test("Pi header-owned auth never starts the SDK ambient federation credential chain", async () => {
  const values = { ANTHROPIC_FEDERATION_RULE_ID: "offline-rule", ANTHROPIC_ORGANIZATION_ID: "offline-org",
    ANTHROPIC_IDENTITY_TOKEN_FILE: "/nonexistent/forbidden-fixture.jwt" };
  const previous = new Map(Object.keys(values).map(key => [key, process.env[key]]));
  Object.assign(process.env, values);
  const paths: string[] = [];
  try {
    const result = await stream({ ...model, provider: "anthropic" }, transcript, {
      headers: { Authorization: "Bearer owned-fixture" },
      fetch: async (input: RequestInfo | URL, init?: RequestInit) => {
        const request = new Request(input, init); paths.push(new URL(request.url).pathname);
        assert.equal(request.headers.get("authorization"), "Bearer owned-fixture");
        return sseResponse();
      },
    }).result();
    assert.equal(result.stopReason, "stop", result.errorMessage);
    assert.deepEqual(paths, ["/v1/messages"]);
  } finally {
    for (const [key, value] of previous) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
  }
});
