import assert from "node:assert/strict";
import test from "node:test";
import { attachmentHash, attachmentMarkers, encodeAttachmentBody, restoreAttachmentBody } from "../src/attachments.ts";

function b64(bytes: number, length = 128): string {
  const buf = Buffer.alloc(length);
  for (let i = 0; i < length; i++) buf[i] = (bytes * 31 + i * 17) & 255;
  return buf.toString("base64");
}

test("deduplicates repeated base64 payloads in one request and restores byte-exact", () => {
  const image = b64(1, 192);
  const dataUrl = `data:image/png;base64,${image}`;
  const body = JSON.stringify({
    session: "s",
    messages: [
      { role: "user", content: [{ type: "image", source: { type: "base64", data: image } }] },
      { role: "user", content: [{ type: "image_url", image_url: { url: dataUrl } }] },
    ],
  });
  const enc = encodeAttachmentBody(body, { sessionId: "s", minBytes: 64 });
  assert.equal(enc.dedup, true);
  assert.equal(enc.attachments.length, 1);
  assert.equal(enc.attachments[0].data, image);
  assert.equal(enc.attachments[0].length, image.length);
  assert.equal(enc.attachments[0].hash, attachmentHash(image));
  assert.equal(attachmentMarkers(enc.encoded).length, 2);
  assert.ok(enc.encoded.includes("data:image/png;base64,"), "data URL prefix stays inline");
  assert.ok(enc.encoded.length < body.length);
  assert.equal(restoreAttachmentBody(enc.encoded, enc.attachments), body);
});

test("preserves ordering, adjacent markers and unicode around attachments", () => {
  const a = b64(2, 128), b = b64(3, 128), c = b64(4, 128);
  const body = `{"\u043f\u0440\u0438\u0432\u0435\u0442":[${JSON.stringify(a)},${JSON.stringify(a)},${JSON.stringify(b)},${JSON.stringify(c)}],"emoji":"\u{1F600}"}`;
  const enc = encodeAttachmentBody(body, { sessionId: "s", minBytes: 64 });
  assert.equal(enc.dedup, true);
  assert.equal(enc.attachments.length, 3);
  assert.equal(attachmentMarkers(enc.encoded).length, 4);
  assert.equal(restoreAttachmentBody(enc.encoded, enc.attachments), body);
});

test("small, missing-session, truncated, malformed and NUL bodies stay inline", () => {
  const small = b64(9, 24);
  for (const [body, opts] of [
    [JSON.stringify({ image: small }), { sessionId: "s", minBytes: 64 }],
    [JSON.stringify({ image: b64(1, 128) }), { sessionId: "", minBytes: 64 }],
    [JSON.stringify({ image: b64(1, 128) }), { sessionId: "s", minBytes: 64, truncated: true }],
    [`{"image":"${b64(1, 128)}"`, { sessionId: "s", minBytes: 64 }],
    [`{"image":"${b64(1, 128)}\u0000"}`, { sessionId: "s", minBytes: 64 }],
  ] as const) {
    const enc = encodeAttachmentBody(body, opts);
    assert.equal(enc.dedup, false);
    assert.equal(enc.encoded, body);
    assert.deepEqual(enc.attachments, []);
  }
  const withNul = '{"x":"' + "a\0b" + '"}';
  const enc = encodeAttachmentBody(withNul, { sessionId: "s", minBytes: 4 });
  assert.equal(enc.dedup, false);
  assert.equal(enc.encoded, withNul);
});

test("invalid base64 or marker-like text in JSON is not touched", () => {
  const badChars = "A".repeat(64) + "!" + "B".repeat(64);
  const badLen = "A".repeat(63);
  for (const payload of [badChars, badLen]) {
    const body = JSON.stringify({ image: payload, text: "\u0000PAG1:" + "a".repeat(64) + ":64\u0000" });
    const enc = encodeAttachmentBody(body, { sessionId: "s", minBytes: 64 });
    assert.equal(enc.dedup, false);
    assert.equal(enc.encoded, body);
  }
});

test("padding and base64url-like separators are handled only when valid", () => {
  const raw = b64(7, 130); // length 176, has == padding
  assert.ok(raw.endsWith("=="));
  const body = JSON.stringify({ image: raw });
  const enc = encodeAttachmentBody(body, { sessionId: "s", minBytes: 64 });
  assert.equal(enc.dedup, true);
  assert.equal(restoreAttachmentBody(enc.encoded, enc.attachments), body);
  const unpadded = "A".repeat(126);
  const enc2 = encodeAttachmentBody(JSON.stringify({ image: unpadded }), { sessionId: "s", minBytes: 64 });
  assert.equal(enc2.dedup, false);
});

test("limits fall back to inline; marker parsing is strict", () => {
  const body = JSON.stringify({ a: b64(1, 128), b: b64(2, 128) });
  const enc = encodeAttachmentBody(body, { sessionId: "s", minBytes: 64, maxAttachments: 1 });
  assert.equal(enc.dedup, false);
  const enc2 = encodeAttachmentBody(body, { sessionId: "s", minBytes: 64, maxMarkers: 1 });
  assert.equal(enc2.dedup, false);
  const ok = encodeAttachmentBody(JSON.stringify({ a: b64(1, 128) }), { sessionId: "s", minBytes: 64 });
  assert.throws(() => restoreAttachmentBody(ok.encoded, []), /missing attachment/);
  const tampered = { ...ok.attachments[0], hash: "0".repeat(64) };
  assert.throws(() => restoreAttachmentBody(ok.encoded, [tampered]), /missing attachment/);
  assert.throws(() => restoreAttachmentBody(ok.encoded + "\0", ok.attachments), /corrupt|invalid|missing/);
});
