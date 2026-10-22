import assert from "node:assert/strict";
import { createServer } from "node:http";
import { once } from "node:events";
import { gunzipSync } from "node:zlib";
import { LangfuseMedia } from "@langfuse/core";
import { getRuntime, forceShutdownRuntime } from "../../src/langfuse.ts";
import { state } from "../../src/state.ts";

const prefix = process.argv[2] === "prefixed" ? "/tenant/langfuse" : "";
const media = new LangfuseMedia({ contentType: "image/png", contentBytes: Buffer.from("hello"), source: "bytes" });
const mediaId = await media.getId();
const hash = await media.getSha256Hash();
let host = "";
const requests: Array<{ path: string; headers: Record<string, any>; body: Buffer }> = [];
const server = createServer((request, response) => {
  const chunks: Buffer[] = [];
  request.on("data", chunk => chunks.push(chunk));
  request.on("end", () => {
    const path = request.url!.startsWith(prefix + "/api/") ? request.url!.slice(prefix.length) : request.url!;
    requests.push({ path: request.url!, headers: request.headers, body: Buffer.concat(chunks) });
    if (path === "/api/public/media") {
      response.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify({ mediaId, uploadUrl: `${host}/upload` }));
    } else if (path === "/upload") response.writeHead(201).end("");
    else if (path === "/api/public/otel/v1/traces" || request.method === "PATCH") {
      response.writeHead(200, { "Content-Type": "application/json" }).end("{}");
    } else response.writeHead(404).end("{}");
  });
});
server.listen(0, "127.0.0.1");
await once(server, "listening");
host = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
process.env.LANGFUSE_MEDIA_UPLOAD_ENABLED = "true";
state.config = { host: host + prefix, publicKey: "fixture", secretKey: "fixture" };
try {
  const runtime = await getRuntime();
  const observation = runtime.startObservation("media-wire", { input: { image: "data:image/png;base64,aGVsbG8=" } });
  observation.end();
  await forceShutdownRuntime();
  assert.equal(requests.length, 4);
  const allocation = requests.find(request => request.path === prefix + "/api/public/media")!;
  const put = requests.find(request => request.path === "/upload")!;
  const patch = requests.find(request => request.path === prefix + `/api/public/media/${encodeURIComponent(mediaId!)}`)!;
  const trace = requests.find(request => request.path === prefix + "/api/public/otel/v1/traces")!;
  assert.deepEqual(JSON.parse(allocation.body.toString()), {
    contentLength: 5, traceId: observation.traceId, observationId: observation.id,
    field: "input", contentType: "image/png", sha256Hash: hash,
  });
  for (const request of [allocation, patch]) {
    assert.equal(request.headers.authorization, `Basic ${Buffer.from("fixture:fixture").toString("base64")}`);
    assert.equal(request.headers["x-langfuse-sdk-name"], "javascript");
    assert.equal(request.headers["x-langfuse-sdk-version"], "6.0.1");
    assert.equal(request.headers["x-langfuse-public-key"], "fixture");
    assert.equal(request.headers["content-type"], "application/json");
  }
  assert.equal(put.body.toString(), "hello");
  assert.equal(put.headers.authorization, undefined);
  assert.equal(put.headers["content-type"], "image/png");
  assert.equal(put.headers["x-amz-checksum-sha256"], hash);
  assert.equal(put.headers["x-ms-blob-type"], "BlockBlob");
  const status = JSON.parse(patch.body.toString());
  assert.equal(status.uploadHttpStatus, 201);
  assert.equal(status.uploadHttpError, "");
  assert.ok(Number.isFinite(Date.parse(status.uploadedAt)));
  assert.ok(status.uploadTimeMs >= 0);
  const payload = (trace.headers["content-encoding"] === "gzip" ? gunzipSync(trace.body) : trace.body).toString();
  assert.match(payload, /@@@langfuseMedia/);
  assert.ok(payload.includes(mediaId!));
  assert.equal(payload.includes("aGVsbG8="), false);
  console.log(JSON.stringify({ prefix, requests: requests.length, verified: true }));
} finally {
  await forceShutdownRuntime();
  server.closeAllConnections();
  await new Promise<void>(resolve => server.close(() => resolve()));
}
