import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import test from "node:test";

test("verification does not restart an unrelated npm executable from PATH", async () => {
  const root = fileURLToPath(new URL("..", import.meta.url));
  const directory = await mkdtemp(join(tmpdir(), "pi-toolchain-"));
  try {
    await writeFile(join(directory, "npm"), "#!/bin/sh\necho 'unexpected PATH npm' >&2\nexit 41\n", { mode: 0o755 });
    const pkg = JSON.parse(await readFile(join(root, "package.json"), "utf8"));
    assert.doesNotMatch(pkg.scripts["test:otel3-package"], /\bnpm\b/, "SDK verification must keep the selected npm executable");
    const result = spawnSync("/bin/sh", ["-c", pkg.scripts.typecheck], { cwd: root, encoding: "utf8",
      env: { ...process.env, PATH: `${directory}:${join(root, "node_modules/.bin")}:${process.env.PATH}` }, timeout: 30000 });
    assert.equal(result.status, 0, result.stderr);
  } finally { await rm(directory, { recursive: true, force: true }); }
});
