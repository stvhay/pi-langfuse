import assert from "node:assert/strict";
import { createServer } from "node:http";
import { once } from "node:events";
import { setTimeout as delay } from "node:timers/promises";
import { LangfuseMedia } from "@langfuse/core";
import { getRuntime, forceShutdownRuntime, __setRuntimeForTest } from "../../src/langfuse.ts";
import { state } from "../../src/state.ts";

const phase = process.argv[2];
const media = new LangfuseMedia({ contentType: "image/png", contentBytes: Buffer.from("hello"), source: "bytes" });
const mediaId = await media.getId();
let started!: () => void;
const active = new Promise<void>(resolve => { started = resolve; });
let disconnected!: () => void;
const closed = new Promise<boolean>(resolve => { disconnected = () => resolve(true); });
let failedRequest = false;
const realTimeout = globalThis.setTimeout;
globalThis.setTimeout = ((callback: any, ms?: number, ...args: any[]) => {
  const timer = realTimeout(callback, ms, ...args);
  if (phase.endsWith("backoff") && failedRequest && ms !== undefined && ms >= 1_000 && ms < 2_000) queueMicrotask(started);
  return timer;
}) as typeof setTimeout;
let uploads = 0;
let patches = 0;
let traces = 0;
let host = "";
const server = createServer((request, response) => {
  request.resume();
  request.on("end", () => {
    if (request.method === "PATCH") patches++;
    const stalled = (["allocation", "allocation-body"].includes(phase) && request.url === "/api/public/media")
      || (["upload", "upload-body"].includes(phase) && request.url === "/upload")
      || (["patch", "patch-body"].includes(phase) && request.method === "PATCH");
    if (stalled) {
      request.socket.once("close", disconnected);
      if (phase.endsWith("-body")) response.writeHead(request.url === "/upload" ? 201 : 200, { "Content-Type": "application/json" }).write('{"partial":');
      started();
      return;
    }
    if ((phase === "allocation-backoff" && request.url === "/api/public/media")
      || (phase === "patch-backoff" && request.method === "PATCH")) {
      failedRequest = true;
      response.writeHead(503, { "Retry-After": "1", "Content-Type": "application/json" }).end('{"error":"private-api-error-sentinel"}');
    } else if (request.url === "/api/public/media") {
      response.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify({ mediaId, uploadUrl: `${host}/upload` }));
    } else if (request.url === "/upload") {
      uploads++;
      failedRequest = phase === "backoff";
      response.writeHead(failedRequest ? 503 : 201).end("");
    } else if (request.method === "PATCH") {
      response.writeHead(200, { "Content-Type": "application/json" }).end("{}");
    } else if (request.url === "/api/public/otel/v1/traces") {
      traces++;
      response.writeHead(200, { "Content-Type": "application/json" }).end("{}");
    } else response.writeHead(404).end("{}");
  });
});
server.listen(0, "127.0.0.1");
await once(server, "listening");
host = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
process.env.LANGFUSE_MEDIA_UPLOAD_ENABLED = "true";
process.env.LANGFUSE_TIMEOUT = "0.3";
state.config = { host, publicKey: "fixture", secretKey: "fixture" };
try {
  const runtime = await getRuntime();
  runtime.startObservation("media-shutdown", { input: { image: "data:image/png;base64,aGVsbG8=" } }).end();
  await active;
  const patchesBeforeShutdown = patches;
  __setRuntimeForTest(runtime, 50);
  const start = performance.now();
  await forceShutdownRuntime();
  assert.ok(performance.now() - start < 750, "shutdown exceeded its absolute budget");
  if (!phase.endsWith("backoff")) {
    const wait = new AbortController();
    try {
      assert.equal(await Promise.race([closed, delay(500, false, { signal: wait.signal })]), true, "media socket remained active after shutdown");
    } finally { wait.abort(); }
  }
  assert.equal(traces, 1, "stalled media must not prevent trace export");
  assert.equal(patches, patchesBeforeShutdown, "shutdown must not schedule another media status write");
  console.log(JSON.stringify({ phase, uploads, cancelled: true }));
} finally {
  globalThis.setTimeout = realTimeout;
  server.closeAllConnections();
  await new Promise<void>(resolve => server.close(() => resolve()));
}
