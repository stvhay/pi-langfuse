import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";
import test from "node:test";

for (const phase of ["allocation", "allocation-body", "allocation-backoff", "upload", "upload-body", "patch", "patch-body", "patch-backoff", "backoff"]) {
  test(`runtime cancellation stops media ${phase} and permits natural process exit`, async () => {
    const result = await promisify(execFile)(process.execPath,
      ["--import", "tsx", "test/fixtures/media-deadline.ts", phase], {
        cwd: fileURLToPath(new URL("../", import.meta.url)), env: process.env,
        timeout: 5_000, maxBuffer: 1024 * 1024,
      });
    assert.match(result.stdout, /"cancelled":true/);
    assert.doesNotMatch(result.stderr, /private-api-error-sentinel/);
    assert.match(result.stdout, new RegExp(`"phase":"${phase}"`));
  });
}

for (const scope of ["root", "prefixed"]) {
  test(`installed media transport preserves ${scope} wire contract and real media references`, async () => {
    const result = await promisify(execFile)(process.execPath,
      ["--import", "tsx", "test/fixtures/media-wire.ts", scope], {
        cwd: fileURLToPath(new URL("../", import.meta.url)), env: process.env,
        timeout: 5_000, maxBuffer: 1024 * 1024,
      });
    assert.match(result.stdout, /"verified":true/);
  });
}
