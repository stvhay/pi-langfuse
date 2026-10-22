import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { once } from "node:events";
import { createServer, type Server } from "node:http";
import { connect, type Socket } from "node:net";
import { createRequire } from "node:module";
import test from "node:test";

const require = createRequire(import.meta.url);
const genai = createRequire(require.resolve("@google/genai"));
const auth = createRequire(genai.resolve("google-auth-library"));
const port = (server: Server) => (server.address() as { port: number }).port;
const close = async (server: Server) => {
  server.closeAllConnections();
  await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
};

test("Google Auth 11 refreshes through Gaxios 8 and returns iterable headers without ADC", async () => {
  const { OAuth2Client } = genai("google-auth-library");
  const { Gaxios } = auth("gaxios");
  let calls = 0;
  const transporter = new Gaxios({ adapter: async (config: { url: URL; body: unknown }) => {
    calls++;
    assert.equal(new URL(config.url).pathname, "/token");
    assert.match(String(config.body), /grant_type=refresh_token/);
    return { config, data: { access_token: "offline-access", expires_in: 3600, token_type: "Bearer" },
      status: 200, statusText: "OK", headers: new Headers() };
  } });
  const client = new OAuth2Client({ clientId: "offline-client", clientSecret: "offline-secret", transporter });
  client.setCredentials({ refresh_token: "offline-refresh" });
  for (let i = 0; i < 2; i++) {
    const headers = new Headers(await client.getRequestHeaders("https://offline.invalid"));
    assert.equal(headers.get("authorization"), "Bearer offline-access");
  }
  assert.equal(calls, 1);
});

test("GCP metadata 9 validates flavor and preserves large integers with bignumber 11", async () => {
  const metadata = auth("gcp-metadata");
  const oldHost = process.env.GCE_METADATA_HOST, oldIp = process.env.GCE_METADATA_IP;
  let valid = true;
  const server = createServer((request, response) => {
    assert.equal(request.url, "/computeMetadata/v1/project/project-id");
    assert.equal(request.headers["metadata-flavor"], "Google");
    if (valid) response.setHeader("Metadata-Flavor", "Google");
    response.end('{"id":900719925474099312345}');
  });
  server.listen(0, "127.0.0.1"); await once(server, "listening");
  process.env.GCE_METADATA_HOST = process.env.GCE_METADATA_IP = `127.0.0.1:${port(server)}`;
  try {
    const value = await metadata.project("project-id");
    assert.equal(value.id.toString(), "900719925474099312345");
    valid = false;
    await assert.rejects(metadata.project("project-id"), /incorrect Metadata-Flavor header/);
  } finally {
    if (oldHost === undefined) delete process.env.GCE_METADATA_HOST; else process.env.GCE_METADATA_HOST = oldHost;
    if (oldIp === undefined) delete process.env.GCE_METADATA_IP; else process.env.GCE_METADATA_IP = oldIp;
    await close(server);
  }
});

test("Gaxios dynamically loads proxy-agent 9 and agent-base 9 for real CONNECT traffic", async () => {
  const { Gaxios } = auth("gaxios");
  const sockets = new Set<Socket>();
  const target = createServer((_request, response) => {
    response.setHeader("Content-Type", "application/json"); response.end('{"ok":true}');
  });
  target.listen(0, "127.0.0.1"); await once(target, "listening");
  let tunnels = 0;
  const proxy = createServer();
  proxy.on("connection", socket => { sockets.add(socket); socket.on("close", () => sockets.delete(socket)); });
  proxy.on("connect", (request, client, head) => {
    if (request.url !== `127.0.0.1:${port(target)}`) { client.end("HTTP/1.1 403 Forbidden\r\n\r\n"); return; }
    tunnels++;
    const upstream = connect(port(target), "127.0.0.1", () => {
      client.write("HTTP/1.1 200 Connection Established\r\n\r\n");
      if (head.length) upstream.write(head);
      upstream.pipe(client); client.pipe(upstream);
    });
    sockets.add(upstream); upstream.on("close", () => sockets.delete(upstream));
    upstream.on("error", () => client.destroy()); client.on("error", () => upstream.destroy());
  });
  proxy.listen(0, "127.0.0.1"); await once(proxy, "listening");
  try {
    const client = new Gaxios({ proxy: `http://127.0.0.1:${port(proxy)}`, noProxy: [], retry: false, timeout: 2000 });
    for (let i = 0; i < 2; i++) {
      const result = await client.request({ url: `http://127.0.0.1:${port(target)}`, responseType: "json" });
      assert.deepEqual(result.data, { ok: true });
    }
    assert.ok(tunnels >= 1);
    assert.equal(client.agentCache.size, 1);
  } finally {
    for (const socket of sockets) socket.destroy();
    await Promise.all([close(proxy), close(target)]);
  }
});

test("GenAI's resolved protobuf 8 Reader/Writer preserve its generated-code scalar/unknown-field surface", () => {
  const { Reader, Writer } = genai("protobufjs/minimal.js");
  const bytes = Writer.create().uint32(10).string("fixture").uint32(21).float(1.5)
    .uint32(26).bytes(Uint8Array.of(1, 2, 3)).finish();
  const reader = Reader.create(bytes);
  assert.equal(reader.uint32(), 10); assert.equal(reader.string(), "fixture");
  assert.equal(reader.uint32(), 21); assert.equal(reader.float(), 1.5);
  reader.skipType(reader.uint32() & 7); assert.equal(reader.pos, reader.len);
  assert.throws(() => Reader.create(Uint8Array.of(128)).uint32());
});

test("Anthropic's CJS webhook dependency retains independent HMAC vectors with base64 2", () => {
  const anthropic = createRequire(require.resolve("@anthropic-ai/sdk"));
  const { Webhook } = anthropic("standardwebhooks");
  const key = Buffer.from("offline-webhook-key"), payload = '{"fixture":true}', id = "fixture-id";
  const time = new Date(), timestamp = Math.floor(time.getTime() / 1000);
  const webhook = new Webhook(key.toString("base64"));
  const signature = webhook.sign(id, time, payload);
  assert.equal(signature, `v1,${createHmac("sha256", key).update(`${id}.${timestamp}.${payload}`).digest("base64")}`);
  const headers = { "webhook-id": id, "webhook-timestamp": String(timestamp), "webhook-signature": signature };
  assert.deepEqual(webhook.verify(payload, headers), { fixture: true });
  assert.throws(() => webhook.verify('{"fixture":false}', headers));
});
