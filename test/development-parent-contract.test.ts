import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { spawnSync } from "node:child_process";
import test from "node:test";

const require = createRequire(import.meta.url);

test("proper-lockfile releases its owned lock on process exit with signal-exit 4", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pi-parent-lock-"));
  try {
    const target = join(dir, "file");
    await writeFile(target, "fixture");
    const child = spawnSync(process.execPath, ["-e", "require('proper-lockfile').lockSync(process.argv[1])", target],
      { cwd: new URL("..", import.meta.url), encoding: "utf8" });
    assert.equal(child.status, 0, child.stderr);
    const lock = require("proper-lockfile");
    assert.equal(await lock.check(target), false);
    const release = await lock.lock(target);
    assert.equal(await lock.check(target), true);
    await release();
    assert.equal(await lock.check(target), false);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test("cross-spawn command resolution handles latest path-key and which", () => {
  const resolveCommand = require("cross-spawn/lib/util/resolveCommand");
  assert.equal(resolveCommand({ command: "node", options: { env: { PATH: dirname(process.execPath) } } }), process.execPath);
});

test("shebang-command consumes latest default-exported regexp", () => {
  const shebang = require("shebang-command");
  assert.equal(shebang("#!/usr/bin/env node\nconsole.log(1)"), "node");
  assert.equal(shebang("#!/bin/sh\ntrue"), "sh");
  assert.equal(shebang("not a shebang"), null);
});

test("node-fetch preserves data URI bytes, media type and multipart file content", async () => {
  const { default: fetch, File, FormData, Response } = await import("node-fetch");
  for (const url of ["data:text/plain;charset=utf-8,hello%20world", "data:text/plain;base64,aGVsbG8gd29ybGQ="]) {
    const response = await fetch(url);
    assert.equal(await response.text(), "hello world");
    assert.match(response.headers.get("content-type")!, /^text\/plain/);
  }
  const form = new FormData();
  form.set("file", new File(["fixture bytes"], "fixture.txt", { type: "text/plain" }));
  const response = new Response(form);
  const body = await response.text();
  assert.match(body, /filename="fixture.txt"/);
  assert.match(body, /Content-Type: text\/plain/);
  assert.match(body, /fixture bytes/);
});

test("fetch-blob changed-file failure remains a DOMException", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pi-parent-blob-"));
  try {
    const path = join(dir, "fixture");
    await writeFile(path, "before");
    const { fileFrom } = await import("fetch-blob/from.js");
    const file = await fileFrom(path);
    await writeFile(path, "changed size");
    await assert.rejects(file.arrayBuffer(), error => error instanceof DOMException && error.name === "NotReadableError");
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test("Pi explicit and lazy syntax languages load from highlight.js 11", async () => {
  const syntax = await import("../node_modules/@earendil-works/pi-coding-agent/dist/utils/syntax-highlight.js");
  assert.equal(syntax.supportsLanguage("typescript"), true);
  assert.equal(typeof syntax.highlight("const x = 1", { language: "typescript" }), "string");
  await syntax.loadAllHighlightLanguages();
  assert.equal(syntax.supportsLanguage("haskell"), true);
});

for (const mode of ["esm", "cjs"] as const) {
  test(`Google GenAI ${mode} retries real localhost requests through p-retry 8`, async () => {
    let calls = 0;
    const server = createServer((request, response) => {
      request.resume();
      calls++;
      response.setHeader("content-type", "application/json");
      response.statusCode = calls === 1 ? 503 : 200;
      response.end(JSON.stringify(calls === 1 ? { error: { code: 503, message: "fixture retry" } }
        : { candidates: [{ content: { parts: [{ text: "ok" }] } }] }));
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    try {
      const { GoogleGenAI } = mode === "cjs" ? require("@google/genai") : await import("@google/genai");
      const client = new GoogleGenAI({ apiKey: "offline-fixture", httpOptions: {
        baseUrl: `http://127.0.0.1:${(server.address() as { port: number }).port}`,
        retryOptions: { attempts: 2, initialDelay: 0.01, maxDelay: 0.01 },
      } });
      const response = await client.models.generateContent({ model: "fixture", contents: "hello" });
      assert.equal(response.text, "ok");
      assert.equal(calls, 2);
    } finally {
      server.closeAllConnections();
      await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
    }
  });
}
