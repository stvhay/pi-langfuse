import test from "node:test";
import assert from "node:assert/strict";
import { extractUsage, extractCacheMetrics } from "../src/utils.ts";

test("fork contract tests use approved Pi SDK 1.3.0", async () => {
  const { readFile } = await import("node:fs/promises");
  const manifest = JSON.parse(await readFile(new URL(
    "../node_modules/@earendil-works/pi-coding-agent/package.json", import.meta.url,
  ), "utf8"));
  assert.equal(manifest.version, "1.3.0");
});

const readKey = "cache_read_input_tokens";
const writeKey = "cache_creation_input_tokens";

test("cache usage preserves zero and emits only canonical keys", () => {
  for (const usage of [
    { cacheRead: 0, cacheWrite: 0 },
    { cache_read: 0, cache_write: 0 },
    { cachedTokens: 0, cache_write: 0 },
  ]) {
    assert.deepEqual(extractUsage({ usage }), {
      input: 0, output: 0, total: 0, [readKey]: 0, [writeKey]: 0,
    });
  }
  assert.deepEqual(extractUsage({ usage: { cacheRead: 12, cacheWrite: 3 } }), {
    input: 0, output: 0, total: 0, [readKey]: 12, [writeKey]: 3,
  });
});

test("cache usage omits missing and invalid counts; aliases use first valid value", () => {
  assert.deepEqual(extractUsage({ usage: {} }), { input: 0, output: 0, total: 0 });
  for (const value of [true, false, -1, 0.5, NaN, Infinity, "0", null]) {
    assert.deepEqual(extractUsage({ usage: { cacheRead: value, cacheWrite: value } }), {
      input: 0, output: 0, total: 0,
    });
    assert.deepEqual(extractUsage({ usage: {
      cacheRead: value, cache_read: 0, cacheWrite: value, cache_write: 7,
    } }), { input: 0, output: 0, total: 0, [readKey]: 0, [writeKey]: 7 });
  }
  assert.equal(extractUsage({ usage: { cacheRead: 0, cache_read: 42 } })?.[readKey], 0);
});

test("TTL aliases reject invalid primaries and clamp to total cache writes", () => {
  assert.deepEqual(extractUsage({ usage: { cacheWrite: 10, cacheWrite1h: "bad", cache_write_1h: 4 } }), {
    input: 0, output: 0, total: 0, input_cache_creation_5m: 6, input_cache_creation_1h: 4,
  });
  assert.deepEqual(extractUsage({ usage: { cacheWrite: 10, cacheWrite1h: 20 } }), {
    input: 0, output: 0, total: 0, input_cache_creation_1h: 10,
  });
});

test("cache metrics reject invalid counts and preserve valid secondary aliases", () => {
  for (const value of [true, false, -1, 0.5, NaN, Infinity, "0", null]) {
    assert.deepEqual(extractCacheMetrics({ usage: {
      input: value, inputTokens: 20, cacheRead: value, cache_read: 80, cacheWrite: value, cache_write: 10,
    } }), { uncachedInputTokens: 20, cacheReadTokens: 80, cacheWriteTokens: 10, cacheHitRatio: 0.8 });
  }
});
