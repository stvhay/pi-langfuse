import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { createRequire } from "node:module";
import { existsSync, lstatSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("..", import.meta.url));
const npmCli = process.env.PI_LANGFUSE_NPM_CLI || process.env.npm_execpath;
const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^(LANGFUSE_|PI_LANGFUSE_|OTEL_)/.test(key)));

function run(command, args, cwd = root) {
  const result = spawnSync(command, args, { cwd, env, encoding: "utf8" });
  assert.equal(result.status, 0, `${command} ${args.join(" ")}\n${result.stdout}\n${result.stderr}`);
  return result.stdout;
}

function npm(args, cwd = root) {
  assert.ok(npmCli, "set PI_LANGFUSE_NPM_CLI to npm 12.2.1 npm-cli.js");
  return run(process.execPath, [npmCli, ...args], cwd);
}

function inventory(directory) {
  return readdirSync(directory, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => {
      const path = join(entry.parentPath, entry.name);
      return [path.slice(directory.length + 1), createHash("sha256").update(readFileSync(path)).digest("hex")];
    }).sort(([a], [b]) => a.localeCompare(b));
}

test("maintained OTel 3 package builds deterministically and installs real ESM/CJS/types", () => {
  assert.equal(npm(["--version"]).trim(), "12.2.1");
  assert.ok(existsSync(join(root, "package.json")), "maintained SDK port manifest must exist");
  const manifest = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
  assert.equal(manifest.name, "@langfuse/otel");
  assert.equal(manifest.peerDependencies["@opentelemetry/sdk-trace"], "3.0.0");
  assert.equal(manifest.peerDependencies["@opentelemetry/sdk-trace-base"], undefined);
  npm(["run", "build"]);
  const first = inventory(join(root, "dist"));
  assert.ok(first.length > 0);
  npm(["run", "build"]);
  assert.deepEqual(inventory(join(root, "dist")), first, "repeat builds must have byte-identical outputs");

  const temporary = mkdtempSync(join(tmpdir(), "langfuse-otel3-package-"));
  try {
    const packed = JSON.parse(npm(["pack", "--ignore-scripts", "--json", "--pack-destination", temporary]))["@langfuse/otel"];
    const archive = join(temporary, packed.filename);
    assert.equal(packed.integrity, `sha512-${createHash("sha512").update(readFileSync(archive)).digest("base64")}`);
    const project = {
      name: "otel3-installed-contract", version: "0.0.0", private: true, type: "module",
      dependencies: {
        "@langfuse/otel": `file:${archive}`,
        "@langfuse/tracing": "6.0.1",
        "@opentelemetry/context-async-hooks": "3.0.0",
        "@opentelemetry/resources": "3.0.0",
        ...manifest.peerDependencies,
      },
    };
    writeFileSync(join(temporary, "package.json"), `${JSON.stringify(project, null, 2)}\n`);
    npm(["install", "--ignore-scripts", "--strict-peer-deps", "--no-fund"], temporary);
    assert.equal(lstatSync(join(temporary, "node_modules/@langfuse/otel")).isSymbolicLink(), false);
    const tree = JSON.parse(npm(["ls", "--all", "--json"], temporary));
    assert.equal(tree.dependencies["@opentelemetry/sdk-trace"].version, "3.0.0");
    assert.doesNotMatch(JSON.stringify(tree), /"@opentelemetry\/sdk-trace-base"|"@grpc\/grpc-js"|"protobufjs"/);
    writeFileSync(join(temporary, "contract.mjs"), readFileSync(join(root, "test/contract.mjs")));
    run(process.execPath, ["--test", "contract.mjs"], temporary);
    for (const extension of ["mts", "cts"]) {
      writeFileSync(join(temporary, `types.${extension}`), `import { LangfuseSpanProcessor } from "@langfuse/otel";\nimport { TracerProvider, type SpanProcessor } from "@opentelemetry/sdk-trace";\nconst processor: SpanProcessor = new LangfuseSpanProcessor({ mediaUploadEnabled: false });\nnew TracerProvider({ spanProcessors: [processor] });\n`);
    }
    const compiler = join(dirname(createRequire(import.meta.url).resolve("typescript/package.json")), "bin/tsc");
    run(process.execPath, [compiler, "--noEmit", "--strict", "--skipLibCheck", "false", "--module", "NodeNext", "--target", "ES2022", "types.mts", "types.cts"], temporary);
    const audit = JSON.parse(npm(["audit", "--omit=dev", "--json"], temporary));
    assert.equal(audit.metadata.vulnerabilities.total, 0);
  } finally {
    rmSync(temporary, { recursive: true, force: true });
  }
});
