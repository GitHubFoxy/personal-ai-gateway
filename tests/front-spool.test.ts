import assert from "node:assert/strict";
import test from "node:test";
import http from "node:http";
import { spawn, type ChildProcess } from "node:child_process";
import { renameSync, existsSync, mkdtempSync, writeFileSync, readdirSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AddressInfo } from "node:net";
import type { Socket } from "node:net";

const KEY = "L".repeat(48);
const HOST = "pag.test:9446";

class FakeUpstream {
  delayMs = 0;
  holdSse = false;
  open = new Set<http.ServerResponse>();
  response = JSON.stringify({ ok: true });
  seen: string[] = [];
  server: http.Server;
  sockets = new Set<Socket>();
  constructor() {
    this.server = http.createServer((req, res) => {
      let b = "";
      req.on("data", c => (b += c));
      req.on("end", () => {
        this.seen.push(req.url ?? "");
        if (this.holdSse) {
          this.open.add(res);
          res.on("close", () => this.open.delete(res));
          res.writeHead(200, { "content-type": "text/event-stream" }).write('data: {"type":"response.completed"}\n\n');
          return;
        }
        setTimeout(() => res.writeHead(200, { "content-type": "application/json" }).end(this.response), this.delayMs);
      });
    });
    this.server.on("connection", s => { this.sockets.add(s); s.on("close", () => this.sockets.delete(s)); });
  }
  listen(): Promise<number> { return new Promise(r => this.server.listen(0, "127.0.0.1", () => r((this.server.address() as AddressInfo).port))); }
  close(): Promise<void> { for (const s of this.sockets) s.destroy(); return new Promise(r => this.server.close(() => r())); }
}

class FakeClickHouse {
  rows = new Map<string, Record<string, unknown>[]>();
  control: Record<string, unknown> | null = null;
  insertDelay = 0;
  hang = false;
  denySelect = false;
  selectCalls = 0;
  storeThenFail = 0;
  insertStarted = 0;
  insertCalls = 0;
  server: http.Server;
  sockets = new Set<Socket>();
  constructor() {
    this.server = http.createServer((req, res) => {
      let body = "";
      req.on("data", c => (body += c));
      req.on("end", async () => {
        const q = new URL(req.url ?? "/", "http://x").searchParams.get("query") ?? body;
        if (q.startsWith("SELECT mode, generation, active_table")) {
          if (!this.control) { res.writeHead(404).end("UNKNOWN_TABLE"); return; }
          res.writeHead(200).end(JSON.stringify(this.control) + "\n");
          return;
        }
        if (q.startsWith("SYSTEM RELOAD DICTIONARY")) { res.writeHead(200).end("ok"); return; }
        if (q.startsWith("SELECT session_id, hash, length")) { res.writeHead(200).end(""); return; }
        if (q.startsWith("INSERT INTO")) {
          this.insertCalls++;
          this.insertStarted++;
          if (this.hang) return; // never answer
          const table = /^INSERT INTO (\S+)/.exec(q)?.[1] ?? "unknown";
          const rows = body.split("\n").filter(Boolean).map(l => JSON.parse(l) as Record<string, unknown>);
          if (this.insertDelay > 0) await new Promise(r => setTimeout(r, this.insertDelay));
          if (this.storeThenFail > 0) {
            this.storeThenFail--;
            const list = this.rows.get(table) ?? [];
            list.push(...rows);
            this.rows.set(table, list);
            res.writeHead(500).end("injected ack loss");
            return;
          }
          const list = this.rows.get(table) ?? [];
          list.push(...rows);
          this.rows.set(table, list);
          res.writeHead(200).end("ok");
          return;
        }
        if (q.startsWith("SELECT DISTINCT toString(id)")) {
          this.selectCalls++;
          if (this.denySelect) { res.writeHead(403).end(); return; }
          const table = /FROM (\S+)/.exec(q)?.[1] ?? "";
          const ids = (this.rows.get(table) ?? []).map(r => String(r.id));
          res.writeHead(200, { "content-type": "text/plain" }).end(ids.join("\n") + (ids.length ? "\n" : ""));
          return;
        }
        res.writeHead(200).end("");
      });
    });
    this.server.on("connection", s => { this.sockets.add(s); s.on("close", () => this.sockets.delete(s)); });
  }
  listen(): Promise<number> { return new Promise(r => this.server.listen(0, "127.0.0.1", () => r((this.server.address() as AddressInfo).port))); }
  stored(table = "pag.requests") { return this.rows.get(table) ?? []; }
  close(): Promise<void> { for (const s of this.sockets) s.destroy(); return new Promise(r => this.server.close(() => r())); }
}

type FrontHandle = { child: ChildProcess; port: number; dir: string; stop: () => Promise<number>; kill: () => Promise<void>; log: () => string };

async function startFront(opts: { dir: string; chPort: number; upPort: number; spool?: Record<string, unknown>; extraConfig?: Record<string, unknown> }): Promise<FrontHandle> {
  const { dir, chPort, upPort } = opts;
  writeFileSync(join(dir, "client.key"), KEY + "\n");
  writeFileSync(join(dir, "ch.pass"), "x\n");
  writeFileSync(join(dir, "config.json"), JSON.stringify({
    listen: { host: "127.0.0.1", port: 0 },
    upstream: `http://127.0.0.1:${upPort}`,
    clientKeyFile: join(dir, "client.key"),
    providers: { claude: { "4router": "c4r", vercel: "cvc" }, gemini: { "4router": "g4r", vercel: "gvc" } },
    settingsFile: join(dir, "settings.json"),
    admin: { hosts: [HOST], peers: ["127.0.0.1"] },
    clickhouse: { url: `http://127.0.0.1:${chPort}`, user: "x", passFile: join(dir, "ch.pass") },
    spool: { flushIntervalMs: 120, insertTimeoutMs: 1500, shutdownTimeoutMs: 3000, backpressureTimeoutMs: 300, ...(opts.spool ?? {}) },
    decisions: { alias: "decision", routes: [] },
    ...(opts.extraConfig ?? {}),
  }));
  const child = spawn(process.execPath, ["src/front.ts"], { env: { ...process.env, PAG_FRONT_CONFIG: join(dir, "config.json") }, stdio: ["ignore", "pipe", "pipe"] });
  let output = "";
  const port = await new Promise<number>((resolve, reject) => {
    child.stdout!.on("data", d => { output += String(d); const m = /pag-front on [^:]+:(\d+)/.exec(output); if (m) resolve(+m[1]); });
    child.stderr!.on("data", d => { output += String(d); });
    child.on("exit", code => reject(new Error(`front exited ${code}: ${output}`)));
  });
  const waitExit = new Promise<number>(resolve => child.once("exit", (code, sig) => resolve(code ?? (sig ? 128 : 1))));
  return {
    child, port, dir,
    log: () => output,
    stop: async () => {
      child.kill("SIGTERM");
      const code = await Promise.race([waitExit, new Promise<number>(r => setTimeout(() => { child.kill("SIGKILL"); r(999); }, 6000))]);
      return code;
    },
    kill: async () => { child.kill("SIGKILL"); await waitExit; },
  };
}

function request(port: number, path = "/v1/messages", body: unknown = { model: "claude-haiku-5-5" }, chunked = false): Promise<{ status: number; text: string }> {
  const data = JSON.stringify(body);
  return new Promise((resolve, reject) => {
    const r = http.request({ host: "127.0.0.1", port, method: "POST", path, headers: { host: HOST, authorization: "Bearer " + KEY, "content-type": "application/json" } }, res => {
      let t = ""; res.on("data", c => (t += c)); res.on("end", () => resolve({ status: res.statusCode ?? 0, text: t }));
    });
    r.on("error", reject);
    if (chunked) r.write(data);
    r.end(chunked ? undefined : data);
  });
}

async function waitFor(check: () => boolean, timeout = 5000): Promise<void> {
  const start = Date.now();
  while (!check()) {
    if (Date.now() - start > timeout) throw new Error("timeout waiting for condition");
    await new Promise(r => setTimeout(r, 25));
  }
}
function spoolFiles(dir: string): string[] {
  try { return readdirSync(join(dir, "spool")).filter(n => n.startsWith("pending-")); } catch { return []; }
}

test("SIGTERM during an in-flight insert waits for active flush and the queued batch", async () => {
  const up = new FakeUpstream(), ch = new FakeClickHouse();
  const upPort = await up.listen(), chPort = await ch.listen();
  const dir = mkdtempSync(join(tmpdir(), "pag-spool-sigterm-"));
  ch.insertDelay = 900;
  const front = await startFront({ dir, chPort, upPort });
  try {
    await request(front.port, "/v1/messages", { model: "claude-haiku-5-5", n: 1 });
    await waitFor(() => ch.insertStarted >= 1);
    await request(front.port, "/v1/messages", { model: "claude-haiku-5-5", n: 2 });
    const code = await front.stop();
    assert.equal(code, 0, front.log());
    await waitFor(() => ch.stored().length === 2);
    assert.equal(new Set(ch.stored().map(r => String(r.id))).size, 2);
    assert.equal(spoolFiles(dir).length, 0);
  } finally { await up.close(); await ch.close(); }
});

test("SIGTERM also waits for an upstream response that has not entered the spool yet", async () => {
  const up = new FakeUpstream(), ch = new FakeClickHouse();
  up.delayMs = 400;
  const dir = mkdtempSync(join(tmpdir(), "pag-active-"));
  const front = await startFront({ dir, chPort: await ch.listen(), upPort: await up.listen() });
  try {
    const response = request(front.port);
    await waitFor(() => up.seen.length === 1);
    assert.equal(spoolFiles(dir).length, 0);
    const stopped = front.stop();
    assert.equal((await response).status, 200);
    assert.equal(await stopped, 0);
    assert.equal(ch.stored().length, 1);
    assert.equal(spoolFiles(dir).length, 0);
  } finally { await up.close(); await ch.close(); }
});

test("hung insert: shutdown exits nonzero with bounded spool, restart recovers exactly once", async () => {
  const up = new FakeUpstream(), ch = new FakeClickHouse();
  const upPort = await up.listen(), chPort = await ch.listen();
  const dir = mkdtempSync(join(tmpdir(), "pag-spool-restart-"));
  ch.hang = true;
  const front = await startFront({ dir, chPort, upPort, spool: { shutdownTimeoutMs: 350 } });
  try {
    await request(front.port);
    await waitFor(() => spoolFiles(dir).length === 1);
    const dirStat = statSync(join(dir, "spool"));
    assert.equal(dirStat.mode & 0o777, 0o700);
    const fileStat = statSync(join(dir, "spool", spoolFiles(dir)[0]));
    assert.equal(fileStat.mode & 0o777, 0o600);
    const code = await front.stop();
    assert.notEqual(code, 0, "must not report success while a spool entry remains");
    assert.equal(spoolFiles(dir).length, 1);
    ch.hang = false;
    const restarted = await startFront({ dir, chPort, upPort });
    await waitFor(() => ch.stored().length === 1);
    await waitFor(() => spoolFiles(dir).length === 0);
    const exitCode = await restarted.stop();
    assert.equal(exitCode, 0, restarted.log());
    assert.equal(ch.stored().length, 1);
  } finally { await up.close(); await ch.close(); }
});

test("crash recovery replays spooled rows after SIGKILL", async () => {
  const up = new FakeUpstream(), ch = new FakeClickHouse();
  const upPort = await up.listen(), chPort = await ch.listen();
  const dir = mkdtempSync(join(tmpdir(), "pag-spool-kill-"));
  ch.hang = true;
  const front = await startFront({ dir, chPort, upPort });
  try {
    await request(front.port, "/v1/messages", { model: "claude-haiku-5-5", n: 1 });
    await request(front.port, "/v1/messages", { model: "claude-haiku-5-5", n: 2 });
    await waitFor(() => spoolFiles(dir).length === 2);
    await front.kill();
    ch.hang = false;
    const restarted = await startFront({ dir, chPort, upPort });
    await waitFor(() => ch.stored().length === 2);
    await waitFor(() => spoolFiles(dir).length === 0);
    const exitCode = await restarted.stop();
    assert.equal(exitCode, 0, restarted.log());
    assert.equal(new Set(ch.stored().map(r => String(r.id))).size, 2);
  } finally { await up.close(); await ch.close(); }
});

test("lost ACK after successful insert checks existing ids and does not duplicate", async () => {
  const up = new FakeUpstream(), ch = new FakeClickHouse();
  const upPort = await up.listen(), chPort = await ch.listen();
  const dir = mkdtempSync(join(tmpdir(), "pag-spool-ack-"));
  ch.storeThenFail = 1;
  const front = await startFront({ dir, chPort, upPort });
  try {
    await request(front.port, "/v1/messages", { model: "claude-haiku-5-5", n: 1 });
    await request(front.port, "/v1/messages", { model: "claude-haiku-5-5", n: 2 });
    await waitFor(() => ch.stored().length === 2);
    await waitFor(() => spoolFiles(dir).length === 0, 4000);
    const exitCode = await front.stop();
    assert.equal(exitCode, 0, front.log());
    assert.equal(ch.stored().length, 2, "idempotent replay must not duplicate rows after ACK loss");
    assert.equal(new Set(ch.stored().map(r => String(r.id))).size, 2);
  } finally { await up.close(); await ch.close(); }
});

test("full spool applies backpressure without forwarding, and keeps pending entries on timeout", async () => {
  const up = new FakeUpstream(), ch = new FakeClickHouse();
  const upPort = await up.listen(), chPort = await ch.listen();
  const dir = mkdtempSync(join(tmpdir(), "pag-spool-full-"));
  ch.hang = true;
  const front = await startFront({ dir, chPort, upPort, spool: { maxEntries: 1, maxBytes: 4 * 1024 * 1024, shutdownTimeoutMs: 250 } });
  try {
    const r1 = await request(front.port, "/v1/messages", { model: "claude-haiku-5-5", n: 1 });
    assert.equal(r1.status, 200);
    await waitFor(() => spoolFiles(dir).length === 1);
    const r2 = await request(front.port, "/v1/messages", { model: "claude-haiku-5-5", n: 2 });
    assert.equal(r2.status, 503);
    assert.equal(up.seen.length, 1, "backpressured request was not forwarded");
    const code = await front.stop();
    assert.notEqual(code, 0);
    assert.equal(spoolFiles(dir).length, 1);
  } finally { await up.close(); await ch.close(); }
});

const ATTACH_CFG = { deduplicate: true, minBytes: 64, dictionarySourceCollection: "pag_attachments", controlTable: "pag.request_storage_control", lockTable: "pag.request_migration_lock" };

test("front refuses inactive schema at startup and pauses while migration is switching", async () => {
  const up = new FakeUpstream(), ch = new FakeClickHouse();
  const upPort = await up.listen(), chPort = await ch.listen();
  const dir = mkdtempSync(join(tmpdir(), "pag-spool-control-"));
  ch.control = { mode: "inline", source_engine: "MergeTree", generation: 1, active_table: "pag.requests", source_table: "pag.requests", requests_table: "pag.requests_data", attachments_table: "pag.request_attachments", view_table: "pag.requests_dedup_view", dictionary_table: "pag.request_attachment_lookup" };
  await assert.rejects(startFront({ dir, chPort, upPort, extraConfig: { attachments: ATTACH_CFG } }), /inactive storage schema/);
  ch.control = { mode: "dedup", source_engine: "View", generation: 1, active_table: "pag.requests_data", source_table: "pag.requests", requests_table: "pag.requests_data", attachments_table: "pag.request_attachments", view_table: "pag.requests_dedup_view", dictionary_table: "pag.request_attachment_lookup" };
  const front = await startFront({
    dir, chPort, upPort, extraConfig: { attachments: ATTACH_CFG },
    spool: { shutdownTimeoutMs: 500 },
  });
  try {
    const r = await request(front.port, "/v1/messages", { model: "claude-haiku-5-5", n: 1 });
    assert.equal(r.status, 200);
    await waitFor(() => spoolFiles(dir).length === 1);
    ch.control = { ...ch.control!, mode: "switching" };
    await new Promise(r => setTimeout(r, 350));
    assert.equal(ch.stored("pag.requests_data").length, 0, "paused writer must not insert during switching");
    assert.equal(spoolFiles(dir).length, 1);
    ch.control = { ...ch.control!, mode: "dedup" };
    await waitFor(() => ch.stored("pag.requests_data").length === 1);
    await waitFor(() => spoolFiles(dir).length === 0);
    // Generation mismatch refuses writes and preserves spool on timed shutdown.
    ch.control = { ...ch.control!, generation: 2 };
    await request(front.port, "/v1/messages", { model: "claude-haiku-5-5", n: 2 });
    await waitFor(() => spoolFiles(dir).length === 1);
    await new Promise(r => setTimeout(r, 300));
    assert.equal(ch.stored("pag.requests_data").length, 1);
    const code = await front.stop();
    assert.notEqual(code, 0);
    assert.equal(spoolFiles(dir).length, 1);
  } finally { await up.close(); await ch.close(); }
});

test("shutdown deadline snapshots a completed SSE still held open exactly once", async () => {
  const up = new FakeUpstream(), ch = new FakeClickHouse();
  up.holdSse = true;
  const dir = mkdtempSync(join(tmpdir(), "pag-open-sse-"));
  const chPort = await ch.listen(), upPort = await up.listen();
  ch.hang = true;
  const front = await startFront({ dir, chPort, upPort, spool: { shutdownTimeoutMs: 250 } });
  try {
    await new Promise<void>((resolve, reject) => {
      const r = http.request({ host: "127.0.0.1", port: front.port, path: "/v1/responses", method: "POST" }, res => {
        assert.equal(res.statusCode, 200);
        res.once("data", data => { assert.match(String(data), /response.completed/); resolve(); });
        res.on("error", () => {});
      });
      r.on("error", reject);
      r.end("{}");
    });
    assert.equal(spoolFiles(dir).length, 0);
    assert.equal(await front.stop(), 1);
    assert.equal(spoolFiles(dir).length, 1);
    ch.hang = false;
    const replay = await startFront({ dir, chPort, upPort });
    await waitFor(() => ch.stored().length === 1);
    assert.equal(await replay.stop(), 0);
    assert.equal(ch.stored().length, 1);
    assert.equal(ch.stored()[0].status, 200);
    assert.equal(ch.stored()[0].truncated, 0);
    assert.match(String(ch.stored()[0].res_body), /response.completed/);
  } finally { await up.close(); await ch.close(); }
});

test("disk outage stops new admission, retains accepted rows and resumes after repair", async () => {
  const up = new FakeUpstream(), ch = new FakeClickHouse();
  const dir = mkdtempSync(join(tmpdir(), "pag-offline-"));
  const front = await startFront({ dir, chPort: await ch.listen(), upPort: await up.listen(), spool: { insertTimeoutMs: 200 } });
  try {
    ch.hang = true;
    up.delayMs = 150;
    const requests = [request(front.port), request(front.port)];
    await waitFor(() => up.seen.length === 2);
    renameSync(join(dir, "spool"), join(dir, "offline"));
    assert.deepEqual((await Promise.all(requests)).map(r => r.status), [200, 200]);
    assert.equal((await request(front.port)).status, 503);
    assert.equal(up.seen.length, 2);
    renameSync(join(dir, "offline"), join(dir, "spool"));
    await waitFor(() => spoolFiles(dir).length === 2);
    ch.hang = false;
    await waitFor(() => ch.stored().length === 2);
    assert.equal((await request(front.port)).status, 200);
    assert.equal(await front.stop(), 0);
    assert.equal(new Set(ch.stored().map(r => r.id)).size, 3);
    assert.equal(ch.stored().length, 3);
  } finally { await up.close(); await ch.close(); }
});

test("hard byte quota covers escaped chunked requests, responses and simultaneous reservations", async () => {
  const up = new FakeUpstream(), ch = new FakeClickHouse();
  const dir = mkdtempSync(join(tmpdir(), "pag-quota-"));
  const chPort = await ch.listen(), upPort = await up.listen();
  const tiny = await startFront({ dir, chPort, upPort, spool: { maxBytes: 1024 } });
  try {
    const large = { model: "claude-haiku-5-5", data: "x".repeat(50000) };
    for (const chunked of [true, false]) assert.equal((await request(tiny.port, "/v1/messages", large, chunked)).status, 503);
    assert.equal(up.seen.length, 0);
    assert.equal(await tiny.stop(), 0);
    ch.hang = true;
    up.response = "\0".repeat(50000);
    const maxBytes = 6 * 50000 + 256 * 1024 + 8192;
    const front = await startFront({ dir, chPort, upPort, spool: { maxBytes, responseCaptureBytes: 50000, insertTimeoutMs: 200 } });
    assert.equal((await request(front.port, "/v1/messages", { ...large, data: "\\".repeat(3500) }, true)).status, 503);
    const results = await Promise.all([request(front.port), request(front.port)]);
    assert.deepEqual(results.map(r => r.status).sort(), [200, 503]);
    assert.equal(results.find(r => r.status === 200)!.text, up.response);
    assert.equal(up.seen.length, 1);
    const files = spoolFiles(dir);
    assert.equal(files.length, 1);
    assert.ok(statSync(join(dir, "spool", files[0])).size <= maxBytes);
    ch.hang = false;
    await waitFor(() => ch.stored().length === 1);
    assert.equal(ch.stored()[0].truncated, 0);
    assert.equal(ch.stored()[0].res_body, up.response);
    assert.equal(await front.stop(), 0);
  } finally { await up.close(); await ch.close(); }
});

test("INSERT-only legacy writer retries a timeout without SELECT or a disk directory", async () => {
  const up = new FakeUpstream(), ch = new FakeClickHouse();
  const dir = mkdtempSync(join(tmpdir(), "pag-insert-only-"));
  const chPort = await ch.listen(), upPort = await up.listen();
  ch.denySelect = true;
  try {
    await assert.rejects(startFront({ dir, chPort, upPort }), /HTTP 403/);
    const legacy = mkdtempSync(join(tmpdir(), "pag-legacy-"));
    const plain = await startFront({ dir: legacy, chPort, upPort, extraConfig: { spool: undefined } });
    await request(plain.port);
    assert.equal(await plain.stop(), 0);
    assert.equal(existsSync(join(legacy, "spool")), false);
    ch.hang = true;
    const front = await startFront({ dir: legacy, chPort, upPort, spool: { enabled: false, insertTimeoutMs: 150 } });
    await request(front.port);
    await waitFor(() => ch.insertCalls >= 2);
    await new Promise(r => setTimeout(r, 200));
    ch.hang = false;
    await waitFor(() => ch.stored().length === 2);
    assert.equal(ch.selectCalls, 1);
    assert.equal((await request(front.port)).status, 200);
    assert.equal(await front.stop(), 0);
    assert.equal(ch.stored().length, 3);
  } finally { await up.close(); await ch.close(); }
});

for (const durable of [false, true]) {
  test(`sixth POST reaches upstream with five open SSE streams (${durable ? "durable" : "default"})`, async t => {
    const up = new FakeUpstream(), ch = new FakeClickHouse();
    const dir = mkdtempSync(join(tmpdir(), "pag-concurrency-"));
    const chPort = await ch.listen(), upPort = await up.listen();
    const front = await startFront({ dir, chPort, upPort, ...(durable
      ? { spool: { enabled: true, maxBytes: 64 * 1024 ** 2, responseCaptureBytes: 1024 ** 2 } }
      : { extraConfig: { spool: undefined } }) });
    const held: Promise<{ status: number; text: string }>[] = [];
    try {
      up.holdSse = true;
      for (let i = 0; i < 5; i++) held.push(request(front.port, "/v1/responses", { stream: true }));
      await waitFor(() => up.open.size === 5);
      if (durable) await new Promise(resolve => setTimeout(resolve, 2000));
      up.holdSse = false;
      const start = Date.now();
      const result = await request(front.port);
      t.diagnostic(`status=${result.status} elapsed_ms=${Date.now() - start} forwarded=${up.seen.length} open=${up.open.size}`);
      assert.equal(result.status, 200);
      assert.equal(up.seen.length, 6);
      assert.equal(up.open.size, 5);
      await waitFor(() => ch.stored().length === 1);
      for (const stream of up.open) stream.end();
      for (const response of await Promise.all(held)) assert.match(response.text, /response.completed/);
      assert.equal(await front.stop(), 0);
      assert.equal(ch.stored().length, 6);
      assert.equal(new Set(ch.stored().map(row => row.id)).size, 6);
      assert.equal(existsSync(join(dir, "spool")), durable);
    } finally {
      for (const stream of up.open) stream.end();
      await Promise.allSettled(held);
      await front.kill();
      await up.close();
      await ch.close();
    }
  });
}
