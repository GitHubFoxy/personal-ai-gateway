import assert from "node:assert/strict";
import test from "node:test";
import http from "node:http";
import { spawn, type ChildProcess } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AddressInfo } from "node:net";
import { attachmentHash, restoreAttachmentBody } from "../src/attachments.ts";

const KEY = "L".repeat(48);
const HOST = "pag.test:9446";
const capturedAttachments: any[] = [];
const capturedRequests: any[] = [];
let failAttachments = false, failRequests = false, failReload = false, cachedMiss = false;
const upstreamBodies: string[] = [];

function b64(seed: number, length = 192): string {
  const b = Buffer.alloc(length);
  for (let i = 0; i < length; i++) b[i] = (seed * 29 + i * 13) & 255;
  return b.toString("base64");
}

const fake = http.createServer((req, res) => {
  let body = "";
  req.on("data", c => (body += c));
  req.on("end", () => {
    const q = new URL(req.url ?? "/", "http://x").searchParams.get("query") ?? "";
    if (q.startsWith("SELECT mode, generation, active_table")) {
      return res.end(JSON.stringify({ mode: "dedup", source_engine: "View", generation: 1, active_table: "pag.requests_data", source_table: "pag.requests", requests_table: "pag.requests_data", attachments_table: "pag.request_attachments", view_table: "pag.requests_dedup_view", dictionary_table: "pag.request_attachment_lookup" }) + "\n");
    }
    if (q.startsWith("SYSTEM RELOAD DICTIONARY")) {
      if (failReload) return res.writeHead(500).end();
      return res.end("ok");
    }
    if (q.startsWith("SELECT session_id, hash, length, length(")) {
      if (q.includes("dictGetOrDefault") && cachedMiss) return res.end("");
      const rows = capturedAttachments.map(a => JSON.stringify({ session_id: a.session_id, hash: a.hash, length: a.length, dlen: a.data.length, chash: attachmentHash(a.data) }));
      return res.end(rows.join("\n") + (rows.length ? "\n" : ""));
    }
    if (q.startsWith("SELECT DISTINCT toString(id)")) {
      const source = q.includes("pag.requests_data") ? capturedRequests : [];
      return res.end(source.map(r => String(r.id)).join("\n") + (source.length ? "\n" : ""));
    }
    if (q.startsWith("INSERT INTO")) {
      const rows = body.split("\n").filter(Boolean).map(line => JSON.parse(line));
      if (q.startsWith("INSERT INTO pag.request_attachments ")) {
        if (failAttachments) { res.writeHead(500); return res.end("attachment failure"); }
        capturedAttachments.push(...rows);
        return res.end("ok");
      }
      if (q.includes("pag.requests_data")) {
        if (failRequests) { res.writeHead(500); return res.end("request failure"); }
        capturedRequests.push(...rows);
        return res.end("ok");
      }
      res.writeHead(500); return res.end("unexpected table: " + q.slice(0, 80));
    }
    upstreamBodies.push(body);
    res.writeHead(200, { "content-type": "application/json" });
    res.end('{"ok":true}');
  });
});

let front: ChildProcess;
let port = 0;
const dir = mkdtempSync(join(tmpdir(), "pag-dedup-"));

async function startFront(): Promise<void> {
  front = spawn(process.execPath, ["src/front.ts"], { env: { ...process.env, PAG_FRONT_CONFIG: join(dir, "config.json") }, stdio: ["ignore", "pipe", "pipe"] });
  port = await new Promise<number>((resolve, reject) => {
    let out = "";
    front.stdout!.on("data", d => { out += d; const m = /pag-front on [^:]+:(\d+)/.exec(out); if (m) resolve(+m[1]); });
    front.stderr!.on("data", d => { if (!String(d).includes("clickhouse")) process.stderr.write(d); });
    front.on("exit", code => reject(new Error(`front exited ${code}: ${out}`)));
  });
}
const stopFront = () => new Promise<void>(r => { front.once("exit", () => r()); front.kill("SIGTERM"); });

function post(path: string, headers: Record<string, string>, body: unknown): Promise<{ status: number; text: string }> {
  const data = typeof body === "string" ? body : JSON.stringify(body);
  return new Promise((resolve, reject) => {
    const r = http.request({ host: "127.0.0.1", port, method: "POST", path, headers: { host: HOST, authorization: "Bearer " + KEY, "content-type": "application/json", ...headers } }, res => {
      let t = ""; res.on("data", c => (t += c)); res.on("end", () => resolve({ status: res.statusCode ?? 0, text: t }));
    });
    r.on("error", reject);
    r.end(data);
  });
}
const waitFor = async (check: () => boolean, timeout = 6000) => {
  const start = Date.now();
  while (!check()) {
    if (Date.now() - start > timeout) throw new Error("timeout waiting for front flush");
    await new Promise(r => setTimeout(r, 50));
  }
};

test.before(async () => {
  await new Promise<void>(r => fake.listen(0, "127.0.0.1", () => r()));
  writeFileSync(join(dir, "client.key"), KEY + "\n");
  writeFileSync(join(dir, "ch.pass"), "x\n");
  writeFileSync(join(dir, "config.json"), JSON.stringify({
    listen: { host: "127.0.0.1", port: 0 },
    upstream: `http://127.0.0.1:${(fake.address() as AddressInfo).port}`,
    clientKeyFile: join(dir, "client.key"),
    providers: { claude: { "4router": "c4r", vercel: "cvc" }, gemini: { "4router": "g4r", vercel: "gvc" } },
    settingsFile: join(dir, "settings.json"),
    admin: { hosts: [HOST], peers: ["127.0.0.1"] },
    clickhouse: { url: `http://127.0.0.1:${(fake.address() as AddressInfo).port}`, user: "x", passFile: join(dir, "ch.pass") },
    attachments: { deduplicate: true, minBytes: 64, requestsTable: "pag.requests_data", attachmentsTable: "pag.request_attachments" },
    decisions: { alias: "decision", routes: [] },
  }));
  await startFront();
});
test.after(async () => { await stopFront(); fake.close(); });

test("dedup writes attachments before markers, keeps forwarding intact and falls back inline on failures", async () => {
  const image = b64(1);
  const originalBody = JSON.stringify({ model: "claude-haiku-5-5", messages: [{ role: "user", content: [{ type: "image", source: { type: "base64", data: image } }, { type: "image", source: { type: "base64", data: image } }] }] });
  const r = await post("/v1/messages", { "x-claude-code-session-id": "sess-1" }, originalBody);
  assert.equal(r.status, 200);
  assert.ok(upstreamBodies[0].includes(image), "proxy forwards the original base64 body");
  await waitFor(() => capturedRequests.some(x => x.session_id === "sess-1"));
  const row = capturedRequests.find(x => x.session_id === "sess-1");
  assert.equal(row._req_body_dedup, 1);
  assert.equal(row.req_body.includes(image), false);
  assert.equal(row.req_body.includes("\0"), true);
  assert.equal(capturedAttachments.length, 1);
  assert.equal(capturedAttachments[0].hash, attachmentHash(image));
  const restored = restoreAttachmentBody(row.req_body, capturedAttachments.map(a => ({ hash: a.hash, length: a.length, data: a.data })));
  assert.equal(restored, originalBody, "stored markers restore the exact original body");

  // Missing session id stays inline.
  const image2 = b64(2);
  const noSession = JSON.stringify({ model: "claude-haiku-5-5", messages: [{ role: "user", content: image2 }] });
  await post("/v1/messages", {}, noSession);
  await waitFor(() => capturedRequests.some(x => x.req_body === noSession));
  const inline = capturedRequests.find(x => x.req_body === noSession);
  assert.equal(inline._req_body_dedup, 0);
  assert.equal(capturedAttachments.length, 1);

  // Attachment table failure falls back to the full inline body.
  failAttachments = true;
  const image3 = b64(3);
  const fallback = JSON.stringify({ model: "claude-haiku-5-5", messages: [{ role: "user", content: image3 }] });
  await post("/v1/messages", { "x-claude-code-session-id": "sess-3" }, fallback);
  await waitFor(() => capturedRequests.some(x => x.session_id === "sess-3"));
  const fb = capturedRequests.find(x => x.session_id === "sess-3");
  assert.equal(fb._req_body_dedup, 0);
  assert.equal(fb.req_body, fallback);
  failAttachments = false;

  // Request insert failure retries the raw batch; attachments may be re-sent idempotently and no body is lost.
  failRequests = true;
  const image4 = b64(4);
  const retryBody = JSON.stringify({ model: "claude-haiku-5-5", messages: [{ role: "user", content: image4 }] });
  await post("/v1/messages", { "x-claude-code-session-id": "sess-4" }, retryBody);
  await new Promise(r => setTimeout(r, 2600));
  assert.equal(capturedRequests.some(x => x.session_id === "sess-4"), false);
  failRequests = false;
  await waitFor(() => capturedRequests.some(x => x.session_id === "sess-4"));
  const retried = capturedRequests.find(x => x.session_id === "sess-4");
  assert.equal(retried._req_body_dedup, 1);
  const relatedAttachments = capturedAttachments.filter(a => a.hash === attachmentHash(image4));
  assert.equal(relatedAttachments.length, 1, "existing attachment is not inserted again on retry");
  assert.equal(restoreAttachmentBody(retried.req_body, relatedAttachments.map(a => ({ hash: a.hash, length: a.length, data: a.data }))), retryBody);
});


test("a stale negative dictionary entry cannot publish a marker after reload failed", async () => {
  const session = "negative-cache";
  const body = JSON.stringify({ model: "claude-haiku-5-5", image: b64(15) });
  const send = async (count: number) => {
    await post("/v1/messages", { "x-session-id": session }, body);
    await waitFor(() => capturedRequests.filter(x => x.session_id === session).length === count);
    return capturedRequests.filter(x => x.session_id === session).at(-1);
  };
  try {
    failReload = cachedMiss = true;
    assert.equal((await send(1)).req_body, body);
    failReload = false;
    assert.equal((await send(2)).req_body, body);
    assert.equal(capturedAttachments.filter(x => x.session_id === session).length, 1);
    cachedMiss = false;
    assert.equal((await send(3))._req_body_dedup, 1);
  } finally { failReload = cachedMiss = false; }
});
