import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { existsSync } from "node:fs";
import { mkdtemp, mkdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

const tool = new URL("../vendor/development-compat/apply.mjs", import.meta.url);
const hash = (value: string) => createHash("sha256").update(value).digest("hex");

test("projection generation rejects already-applied source before replacing provenance", async () => {
  const manifest = new URL("../vendor/development-compat/projection.json", import.meta.url);
  const before = await readFile(manifest, "utf8");
  const result = spawnSync(process.execPath,
    [fileURLToPath(new URL("../vendor/development-compat/generate.mjs", import.meta.url))], { encoding: "utf8" });
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /pristine source required/);
  assert.equal(await readFile(manifest, "utf8"), before);
});
const file = (name: string) => ({ path: `node_modules/fixture/${name}.js`, beforeHash: hash("old"),
  afterHash: hash("new"), edits: [{ start: 0, end: 3, before: "old", after: "new" }] });

async function fixture() {
  const root = await mkdtemp(join(tmpdir(), "pi-dev-projection-"));
  await mkdir(join(root, "node_modules/fixture"), { recursive: true });
  await writeFile(join(root, "package.json"), JSON.stringify({ name: "pi-langfuse" }));
  await writeFile(join(root, "node_modules/fixture/package.json"), JSON.stringify({ name: "fixture", version: "1.0.0" }));
  await writeFile(join(root, "package-lock.json"), JSON.stringify({ packages: {
    "node_modules/fixture": { version: "1.0.0", integrity: "fixture-integrity" },
  } }));
  for (const name of ["a", "b"]) await writeFile(join(root, `node_modules/fixture/${name}.js`), "old");
  const manifest = { schema: 1, packages: [{ path: "node_modules/fixture", name: "fixture", version: "1.0.0",
    integrity: "fixture-integrity" }], files: [file("a"), file("b")] };
  return { root, manifest };
}

for (const scenario of ["idempotence", "preflight", "symlink", "traversal", "lock identity"] as const) {
  test(`development projection ${scenario} stays within verified package files`, async () => {
    assert.ok(existsSync(tool), "verified development projection tool must exist");
    const { applyProjection } = await import(tool.href);
    const { root, manifest } = await fixture();
    try {
      if (scenario === "idempotence") {
        await applyProjection(root, manifest, { checkOnly: true });
        assert.equal(await readFile(join(root, file("a").path), "utf8"), "old");
        assert.equal((await applyProjection(root, manifest)).changed, 2);
        assert.equal((await applyProjection(root, manifest)).changed, 0);
        assert.equal(await readFile(join(root, file("a").path), "utf8"), "new");
      } else {
        if (scenario === "preflight") await writeFile(join(root, file("b").path), "unexpected");
        if (scenario === "symlink") {
          await rm(join(root, file("b").path));
          await symlink(join(root, file("a").path), join(root, file("b").path));
        }
        if (scenario === "traversal") manifest.files[1].path = "node_modules/fixture/../../package.json";
        if (scenario === "lock identity") manifest.packages[0].integrity = "wrong-integrity";
        await assert.rejects(applyProjection(root, manifest));
        assert.equal(await readFile(join(root, file("a").path), "utf8"), "old", "all files must preflight before any mutation");
      }
    } finally { await rm(root, { recursive: true, force: true }); }
  });
}
