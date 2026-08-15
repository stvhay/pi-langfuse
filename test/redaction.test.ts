import test from "node:test";
import assert from "node:assert/strict";

import { redactString, redactValue } from "../src/redaction.ts";
import { shapePayload } from "../src/utils.ts";

test("redacts common secrets recursively before telemetry upload", () => {
  const fakeProviderKey = ["sk", "ant", "api03", "fake-test-abcdefghijklmnop"].join("-");
  const payload = {
    prompt: `use ${fakeProviderKey}`,
    headers: {
      Authorization: "Bearer ghp_abcdefghijklmnopqrstuvwxyz123456",
      Cookie: "session=super-secret",
    },
    nested: [
      "LANGFUSE_SECRET_KEY=sk-lf-1234567890abcdef",
      "-----BEGIN OPENSSH PRIVATE KEY-----\nabc\n-----END OPENSSH PRIVATE KEY-----",
    ],
  };

  const redacted = redactValue(payload) as typeof payload;

  assert.equal(redacted.prompt, "use [REDACTED_SECRET]");
  assert.equal(redacted.headers.Authorization, "[REDACTED_SECRET]");
  assert.equal(redacted.headers.Cookie, "[REDACTED_SECRET]");
  assert.equal(redacted.nested[0], "LANGFUSE_SECRET_KEY=[REDACTED_SECRET]");
  assert.equal(redacted.nested[1], "[REDACTED_SECRET]");
});

test("hashes local absolute paths without exposing user or repository names", () => {
  const redacted = redactString("Wrote /Users/alice/work/private-repo/.env");

  assert.match(redacted, /Wrote \[PATH_HASH:[a-f0-9]{12}\]\/\.env/);
  assert.doesNotMatch(redacted, /alice|private-repo/);
});

test("redactString omits a whole valid media data URI by default", () => {
  const media = "data:image/png;base64,aGVsbG8=";

  assert.equal(redactString(media), "[media data URI omitted]");
});

test("redactString omits embedded media while bounding surrounding text", () => {
  const media = "data:image/png;base64,aGVsbG8=";
  const redacted = redactString(`${"p".repeat(50)} ${media} ${"s".repeat(50)}`, {
    maxStringLength: 8,
  });

  assert.match(redacted, /\[media data URI omitted\]/);
  assert.doesNotMatch(redacted, /data:image|aGVsbG8/);
  assert.ok(redacted.length <= "[media data URI omitted]".length + 2 * (8 + "... [truncated]".length));
});

test("redactString marks malformed media candidates", () => {
  assert.equal(
    redactString("data:image/png;base64,A"),
    "[malformed media data URI]",
  );
});

test("redactString preserves only safe SDK-extractable media candidates", () => {
  const valid = "data:application/vnd.example+json;base64,e30=";
  const rejected = [
    "data:image/AKIA1234567890ABCDEF;base64,aGVsbG8=",
    "data:image//Users/alice;base64,aGVsbG8=",
    "data:image/png;charset=utf-8;base64,aGVsbG8=",
    "data:image/png;base64,AKIA1234567890ABCDEF",
    "data:image/png;base64,/Users/alice",
    "data:image/png;base64,AB==",
    "data:image/png;base64,aGVsbG8===",
  ];

  assert.equal(redactString(valid, { preserveMedia: true }), valid);
  for (const candidate of rejected) {
    const redacted = redactString(candidate, { preserveMedia: true });
    assert.equal(redacted, "[malformed media data URI]", candidate);
    assert.doesNotMatch(redacted, /data:|base64|AKIA|Users/);
  }
});

test("redactString bounds large malformed media candidates to one marker", () => {
  const malformed = `data:image/png;base64,${"A".repeat(100_000)}!`;

  assert.equal(redactString(malformed, { maxStringLength: 8 }), "[malformed media data URI]");
});

test("redactString preserves valid media only when requested", () => {
  const media = "data:image/png;base64,aGVsbG8=";

  assert.equal(redactString(media, { maxStringLength: 8, preserveMedia: true }), media);
});

test("redactString preserves embedded media while redacting bounded surrounding segments", () => {
  const media = "data:image/png;base64,aGVsbG8=";
  const redacted = redactString(
    `Bearer ghp_abcdefghijklmnopqrstuvwxyz123456 ${"p".repeat(100)} ${media} /Users/bob/${"s".repeat(100)}`,
    { maxStringLength: 32, preserveMedia: true },
  );

  assert.ok(redacted.includes(media));
  assert.match(redacted, /\[REDACTED_SECRET\]/);
  assert.match(redacted, /\[PATH_HASH:[a-f0-9]{12}\]/);
  assert.doesNotMatch(redacted, /ghp_|\/Users\/bob/);
});

test("redactString redacts a secret crossing the truncation boundary", () => {
  const redacted = redactString(`1234567 AKIA1234567890ABCDEF-tail`, {
    maxStringLength: 16,
  });

  assert.equal(redacted, "1234567 [REDACTE... [truncated]");
  assert.doesNotMatch(redacted, /AKIA/);
});

test("shapePayload applies redaction while preserving truncation and circular handling", () => {
  const payload: Record<string, unknown> = {
    token: "ghp_abcdefghijklmnopqrstuvwxyz123456",
    cwd: "/Users/alice/work/private-repo",
  };
  payload.self = payload;

  const shaped = shapePayload(payload) as Record<string, unknown>;

  assert.equal(shaped.token, "[REDACTED_SECRET]");
  assert.match(String(shaped.cwd), /^\[PATH_HASH:[a-f0-9]{12}\]$/);
  assert.equal(shaped.self, "[circular]");
});

test("redacts camelCase credential field names", () => {
  const redacted = redactValue({
    apiKey: "plain-provider-key",
    accessToken: "plain-access-token",
    refreshToken: "plain-refresh-token",
    nested: {
      secretKey: "plain-secret-key",
    },
  }) as Record<string, unknown>;

  assert.deepEqual(redacted, {
    apiKey: "[REDACTED_SECRET]",
    accessToken: "[REDACTED_SECRET]",
    refreshToken: "[REDACTED_SECRET]",
    nested: {
      secretKey: "[REDACTED_SECRET]",
    },
  });
});
