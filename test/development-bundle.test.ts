import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { runInNewContext } from "node:vm";
import test from "node:test";

const root = new URL("..", import.meta.url);
const hash = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");

test("SDK bundles have exact latest-graph input/output provenance, not old release chunks", async () => {
  const path = new URL("../vendor/development-compat/bundle-proof.json", import.meta.url);
  assert.ok(existsSync(path), "rebuilt SDK bundle proof must exist");
  const proof = JSON.parse(await readFile(path, "utf8"));
  assert.equal(proof.lockHash, hash(await readFile(new URL("package-lock.json", root))));
  assert.ok(Object.keys(proof.inputs).length > 100);
  assert.ok(Object.keys(proof.outputs).some(path => path.endsWith("bundle/rpc-entry.js")));
  for (const [path, expected] of Object.entries(proof.inputs)) {
    assert.ok(!path.includes("/dist/bundle/"), `old compiled release cannot be an input: ${path}`);
    assert.equal(hash(await readFile(new URL(path, root))), expected, path);
  }
  for (const [path, expected] of Object.entries(proof.outputs)) {
    assert.equal(hash(await readFile(new URL(path, root))), expected, path);
  }
  for (const [name, version] of Object.entries({ "@anthropic-ai/sdk": "1.1.0", "p-retry": "8.0.1",
    "gaxios": "8.3.1", "highlight.js": "11.12.0" })) {
    assert.equal(proof.packages[name], version);
    assert.ok(Object.keys(proof.inputs).some(path => path.startsWith(`node_modules/${name}/`)), `${name} must be rebuilt`);
  }
});

test("HTML export asset runs latest highlight.js, not its old separately vendored copy", async () => {
  const source = await readFile(new URL("node_modules/@earendil-works/pi-coding-agent/dist/core/export-html/vendor/highlight.min.js", root), "utf8");
  const sandbox: { hljs?: { versionString: string; highlight(code: string, options: { language: string }): { value: string } } } = {};
  runInNewContext(source, sandbox, { timeout: 5000 });
  assert.equal(sandbox.hljs?.versionString, "11.12.0");
  assert.ok(source.includes("Copyright (c) 2006, Ivan Sagalaev"), "retain BSD copyright");
  assert.ok(source.includes("Redistributions in binary form must reproduce"), "retain BSD terms");
  assert.match(sandbox.hljs!.highlight("const value = 1", { language: "javascript" }).value, /hljs-keyword/);
});

test("rebuilt Pi CLI starts offline from an empty home", async () => {
  const home = await mkdtemp(join(tmpdir(), "pi-dev-bundle-"));
  try {
    const cli = fileURLToPath(new URL("node_modules/@earendil-works/pi-coding-agent/dist/bundle/cli.js", root));
    const result = spawnSync(cli, ["--version"], { cwd: home,
      env: { PATH: process.env.PATH, HOME: home, PI_CODING_AGENT_DIR: join(home, "agent"), NO_COLOR: "1" },
      encoding: "utf8", timeout: 15000 });
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /1\.4\.0/);
  } finally { await rm(home, { recursive: true, force: true }); }
});
