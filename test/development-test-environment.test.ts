import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import test from "node:test";

test("test runner isolates real provider credentials, telemetry flags and home", async () => {
  const runner = new URL("./run.mjs", import.meta.url);
  assert.ok(existsSync(runner), "hermetic test runner must exist");
  const directory = await mkdtemp(join(tmpdir(), "pi-env-contract-"));
  try {
    const fixture = join(directory, "environment.test.mjs");
    await writeFile(fixture, `import assert from 'node:assert/strict';
      for (const key of ['LANGFUSE_SECRET_KEY','PI_LANGFUSE_PRIVACY','OTEL_EXPORTER_OTLP_ENDPOINT',
        'ANTHROPIC_API_KEY','OPENAI_API_KEY']) assert.equal(process.env[key], undefined, key);
      assert.notEqual(process.env.HOME, ${JSON.stringify(directory)});
      assert.ok(process.env.HOME.includes('pi-langfuse-tests-'));
    `);
    const result = spawnSync(process.execPath, [fileURLToPath(runner), fixture], { encoding: "utf8", timeout: 30000,
      env: { ...process.env, HOME: directory, LANGFUSE_SECRET_KEY: "fixture-only", PI_LANGFUSE_PRIVACY: "conversations",
        OTEL_EXPORTER_OTLP_ENDPOINT: "https://offline.invalid", ANTHROPIC_API_KEY: "fixture-only", OPENAI_API_KEY: "fixture-only" } });
    assert.equal(result.status, 0, result.stderr + result.stdout);
  } finally { await rm(directory, { recursive: true, force: true }); }
});
