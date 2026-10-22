import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

// Registry snapshot for the reviewed same-major development cohort. Real Pi
// session/lifecycle contracts exercise this graph; this is not an audit bypass.
const currentDevelopmentVersions: Record<string, string> = {
  "@aws-sdk/client-bedrock-runtime": "3.1155.0",
  "@aws-sdk/token-providers": "3.1155.0",
  "@google/genai": "2.30.0",
  // p-retry 8 removes @types/retry; Node types must be explicit, not inherited
  // accidentally from an ancestor checkout's node_modules.
  "@types/node": "26.6.5",
  "chalk": "6.0.1",
  "get-east-asian-width": "1.7.0",
  "ignore": "7.0.13",
  "marked": "18.1.1",
  "marked-cjk-friendly": "0.1.3",
  "openai": "7.41.0",
  "quickjs-wasi": "3.6.3",
  "typebox": "1.4.2",
  "undici": "8.12.3",
  "undici-types": "8.12.3",
  "yaml": "2.9.1",
};

test("same-major development cohort resolves current versions in lock and actual installation", async () => {
  const lock = JSON.parse(await readFile(new URL("../package-lock.json", import.meta.url), "utf8"));
  const found = new Set<string>();
  for (const [path, entry] of Object.entries(lock.packages) as [string, { version: string; dev?: boolean }][]) {
    if (!path.includes("node_modules/")) continue;
    const name = path.split("node_modules/").at(-1)!;
    const expected = currentDevelopmentVersions[name];
    if (!expected) continue;
    assert.equal(entry.version, expected, `${path} must not retain inherited old pins`);
    assert.equal(entry.dev, true, `${path} must remain outside the production graph`);
    const installed = JSON.parse(await readFile(new URL(`../${path}/package.json`, import.meta.url), "utf8"));
    assert.equal(installed.version, expected, `${path}: lock-only update is insufficient`);
    found.add(name);
  }
  assert.deepEqual([...found].sort(), Object.keys(currentDevelopmentVersions).sort());
});
