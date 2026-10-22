import { spawnSync } from "node:child_process";
import { mkdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

const root = fileURLToPath(new URL(".", import.meta.url));
const dist = join(root, "dist");
await rm(dist, { recursive: true, force: true });
await mkdir(dist, { recursive: true });
const result = spawnSync(join(root, "node_modules/.bin/tsc"), ["-p", "tsconfig.json"], { cwd: root, stdio: "inherit" });
if (result.status !== 0) process.exit(result.status ?? 1);
for (const [format, extension] of [["esm", "mjs"], ["cjs", "cjs"]]) {
  await build({
    absWorkingDir: root,
    entryPoints: ["src/index.ts"],
    outfile: `dist/index.${extension}`,
    bundle: true,
    packages: "external",
    platform: "node",
    target: "node22",
    format,
    sourcemap: false,
    legalComments: "inline",
  });
}
// NodeNext understands require(ESM) on supported Node versions. Keep one
// compiler-generated declaration graph; validate both consumer module modes.
await writeFile(join(dist, "index.d.cts"), 'export * from "./types/index.js";\n');
