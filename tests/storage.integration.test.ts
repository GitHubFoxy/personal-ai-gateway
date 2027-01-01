/**
 * Integration tests for attachment dedup storage. Skipped unless PAG_TEST_CH_URL
 * points at a writable, isolated ClickHouse test instance. Uses unique synthetic
 * tables and never touches a production database path.
 */
import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { randomBytes } from "node:crypto";
import { ClickHouseClient, Migrator } from "../src/migration.ts";
import { encodeAttachmentBody, restoreAttachmentBody } from "../src/attachments.ts";
import { writerInsert, type AttachmentSettings } from "../src/storage.ts";

const url = process.env.PAG_TEST_CH_URL;
const skip = !url;
const user = process.env.PAG_TEST_CH_USER ?? "default";
const password = process.env.PAG_TEST_CH_PASSWORD ?? (process.env.PAG_TEST_CH_PASSWORD_FILE ? readFileSync(process.env.PAG_TEST_CH_PASSWORD_FILE, "utf8").trim() : "");
const database = process.env.PAG_TEST_CH_DATABASE ?? "pag_integration";
const suffix = process.env.PAG_TEST_RUN ?? randomBytes(4).toString("hex");
if (!/^[a-f0-9]{8}$/.test(suffix) || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(database)) throw new Error("invalid test namespace");
const RUN = `it_${suffix}`;

const COLS = ["ts", "id", "kind", "method", "path", "status", "duration_ms", "ttft_ms", "client_ip", "user_agent", "session_id", "model", "stream", "upstream", "error", "truncated", "req_headers", "req_body", "res_headers", "res_body"];

function fence() {
  const reader = process.env.PAG_TEST_READER, file = process.env.PAG_TEST_READER_PASSWORD_FILE;
  if (!reader || !file) throw new Error("integration cutover requires a separate reader");
  return { writersFenced: true, visibilityWitness: new ClickHouseClient({
    url: url!, user: reader, password: readFileSync(file, "utf8").trim(),
  }) };
}

class FaultyClient extends ClickHouseClient {
  failInsert: ((table: string, rows: Record<string, unknown>[]) => boolean) | null = null;
  failQuery: ((sql: string) => boolean) | null = null;
  insertCalls: string[] = [];
  queryCalls: string[] = [];
  override async insert(table: string, columns: readonly string[], rows: Record<string, unknown>[], timeoutMs?: number): Promise<void> {
    this.insertCalls.push(table);
    if (this.failInsert?.(table, rows)) throw new Error("injected insert failure");
    return super.insert(table, columns, rows, timeoutMs);
  }
  override async insertTSV(table: string, columns: readonly string[], rows: Record<string, unknown>[], timeoutMs?: number): Promise<void> {
    this.insertCalls.push(table);
    if (this.failInsert?.(table, rows)) throw new Error("injected insert failure");
    return super.insertTSV(table, columns, rows, timeoutMs);
  }
  override async query(sql: string, timeoutMs?: number): Promise<string> {
    this.queryCalls.push(sql);
    if (this.failQuery?.(sql)) throw new Error("injected query failure");
    return super.query(sql, timeoutMs);
  }
}

function createSourceSql(table: string): string {
  return `CREATE TABLE ${table} (
    ts DateTime64(3, 'UTC'), id UUID, kind LowCardinality(String), method LowCardinality(String),
    path String, status UInt16, duration_ms UInt32, ttft_ms UInt32, client_ip String,
    user_agent String, session_id String, model String, stream UInt8, upstream String,
    error String, truncated UInt8, req_headers String CODEC(ZSTD(3)), req_body String CODEC(ZSTD(3)),
    res_headers String CODEC(ZSTD(3)), res_body String CODEC(ZSTD(3))
  ) ENGINE = MergeTree PARTITION BY toYYYYMM(ts) ORDER BY (ts, id)`;
}

function fixture(name: string, minBytes = 64): { settings: AttachmentSettings; tables: { source: string; requests: string; attachments: string; state: string; view: string; dict: string }; cleanup: () => Promise<void> } {
  const p = `${database}.${RUN}_${name}`;
  const settings: AttachmentSettings = {
    minBytes,
    sourceTable: p + "_requests",
    requestsTable: p + "_requests_data",
    attachmentsTable: p + "_attachments",
    stateTable: p + "_state",
    viewTable: p + "_view",
    dictionaryName: p + "_dict",
    controlTable: p + "_control",
    lockTable: p + "_lock",
    dictionarySourceCollection: process.env.PAG_TEST_COLLECTION ?? "pag_attachments",
  };
  return {
    settings,
    tables: { source: settings.sourceTable!, requests: settings.requestsTable!, attachments: settings.attachmentsTable!, state: settings.stateTable!, view: settings.viewTable!, dict: settings.dictionaryName! },
    cleanup: async () => {
      const ch = new ClickHouseClient({ url: url!, user, password });
      await ch.query(`DROP DICTIONARY IF EXISTS ${settings.dictionaryName}`);
      for (const table of [settings.viewTable, settings.sourceTable, settings.requestsTable, settings.attachmentsTable,
        settings.stateTable, settings.controlTable, settings.lockTable]) {
        await ch.query(`DROP TABLE IF EXISTS ${table}`);
      }
    },
  };
}

function base64(seed: number, len = 192): string {
  const b = Buffer.alloc(len);
  for (let i = 0; i < len; i++) b[i] = (seed * 37 + i * 11) & 255;
  return b.toString("base64");
}

function row(i: number, req_body: string, session: string, extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    ts: `2026-12-01 00:00:${String(i).padStart(2, "0")}.000`,
    id: `00000000-0000-4000-8000-${String(i).padStart(12, "0")}`,
    kind: "proxy", method: "POST", path: "/v1/messages", status: 200, duration_ms: 10, ttft_ms: 5,
    client_ip: "127.0.0.1", user_agent: "synthetic-test", session_id: session, model: "m", stream: 0,
    upstream: "", error: "", truncated: 0, req_headers: '{"x-pag-key":"test"}', req_body,
    res_headers: "{}", res_body: "data: synthetic\n\n", ...extra,
  };
}

async function setup(name: string, minBytes = 64) {
  const ch = new FaultyClient({ url: url!, user, password });
  await ch.query(`CREATE DATABASE IF NOT EXISTS ${database}`);
  const f = fixture(name, minBytes);
  await ch.query(createSourceSql(f.tables.source));
  return { ch, ...f };
}

test("lossless encode/view/restore, transparency for SQL queries and byte-exact verification", { skip }, async () => {
  const { ch, settings, tables, cleanup } = await setup("basic");
  settings.viewSecurity = "invoker";
  try {
    const img = base64(1);
    const img2 = base64(2, 128);
    const bodies = [
      JSON.stringify({ messages: [{ image: "data:image/png;base64," + img }, { image: img }] }),
      JSON.stringify({ image: img2, text: "Hello World печенье" }),
      JSON.stringify({ plain: "no attachment" }),
      JSON.stringify({ image: "data:image/png;base64," + img }),
      JSON.stringify({ truncated: "".padEnd(80, "x") }),
      JSON.stringify({ invalid: "{\"" + img + "\"" }),
      "{\"x\":\"a\0b\"}",
    ];
    const rows = bodies.map((b, i) => row(i + 1, b, i === 2 ? "" : "sess-basic", { truncated: i === 4 ? 1 : 0 }));
    await ch.insert(tables.source, COLS, rows);
    const mig = new Migrator({ ch, settings });
    await mig.prepare({ ch, settings });
    await mig.backfill({ ch, settings, batchRows: 2, lookbackMs: 0 });
    const v = await mig.verify({ ch, settings });
    assert.equal(v.ok, true, JSON.stringify(v));
    assert.equal(v.left_rows, rows.length);
    assert.equal(v.right_rows, rows.length);
    // Byte-exact restoration of every req_body.
    const restoredRaw = await ch.queryTSVAll(`SELECT toString(id) AS id, hex(req_body) FROM ${tables.view} ORDER BY id FORMAT TabSeparated`);
    assert.equal(restoredRaw.length, rows.length);
    for (const r of restoredRaw) {
      const idx = Number(r[0].slice(-12)) - 1;
      assert.equal(r[1].toLowerCase(), Buffer.from(bodies[idx], "utf8").toString("hex").toLowerCase(), `body mb${idx} differs`);
    }
    // pag-query style expressions run transparently on pag.requests-like view.
    const q = (await ch.queryTSVAll(`SELECT
      count() AS n,
      countIf(positionCaseInsensitive(req_body, 'hello world') > 0) AS hits,
      countIf(substring(req_body, 1, 1) = '{') AS json_rows,
      length(argMax(req_body, ts)) AS last_len
      FROM ${tables.view} FORMAT TabSeparated`))[0];
    assert.equal(Number(q[0]), rows.length);
    assert.equal(Number(q[1]), 1);
    assert.equal(Number(q[2]), rows.length);
    assert.equal(Number(q[3]), Buffer.byteLength(bodies[rows.length - 1]));
    // Attachment retries/duplicates never multiply SELECT rows.
    const rawRows = await ch.query(`SELECT count() FROM ${tables.view} FORMAT TabSeparated`);
    await ch.query(`INSERT INTO ${tables.requests} SELECT * FROM ${tables.requests}`);
    await ch.query(`INSERT INTO ${tables.attachments} SELECT * FROM ${tables.attachments}`);
    assert.equal((await ch.query(`SELECT count() FROM ${tables.view} FORMAT TabSeparated`)).trim(), rawRows.trim());
    assert.equal((await mig.verify({ ch, settings })).ok, true);
  } finally { await cleanup(); }
});

test("missing attachment never silently returns a corrupted body", { skip }, async () => {
  const { ch, settings, tables, cleanup } = await setup("missing");
  try {
    const mig = new Migrator({ ch, settings });
    await mig.prepare({ ch, settings });
    const enc = encodeAttachmentBody(JSON.stringify({ image: base64(3) }), { sessionId: "s", minBytes: 64 });
    const r = row(1, enc.encoded, "s", { _req_body_dedup: 1 });
    await ch.insert(tables.requests, [...COLS, "_req_body_dedup"], [r]);
    await assert.rejects(ch.query(`SELECT req_body FROM ${tables.view} LIMIT 1`), /missing attachment/);
    const meta = await ch.query(`SELECT count() FROM ${tables.view} FORMAT TabSeparated`);
    assert.equal(Number(meta.trim()), 1, "metadata-only query still works");
  } finally { await cleanup(); }
});

test("failure and retry during backfill is resumable and idempotent; concurrent source inserts are picked up", { skip }, async () => {
  const { ch, settings, tables, cleanup } = await setup("retry");
  try {
    const rows = [1, 2, 3].map(i => row(i, JSON.stringify({ image: base64(10 + i), n: i }), "sess-retry"));
    await ch.insert(tables.source, COLS, rows);
    const mig = new Migrator({ ch, settings });
    await mig.prepare({ ch, settings });
    let failed = false;
    ch.failInsert = (table) => {
      if (!failed && table === tables.requests) { failed = true; return true; }
      return false;
    };
    await assert.rejects(mig.backfill({ ch, settings, batchRows: 1, lookbackMs: 0 }), /injected insert failure/);
    ch.failInsert = null;
    // Simulate concurrent source writes while migration is active, including an earlier timestamp inside lookback.
    const concurrent = [
      row(4, JSON.stringify({ image: base64(20) }), "sess-retry"),
      row(6, JSON.stringify({ image: base64(21) }), "sess-retry", { ts: "2026-12-01 00:00:02.500" }),
    ];
    await ch.insert(tables.source, COLS, concurrent);
    await mig.backfill({ ch, settings, batchRows: 2, lookbackMs: 60_000 });
    const v = await mig.verify({ ch, settings });
    assert.equal(v.ok, true, JSON.stringify(v));
    const count = Number((await ch.query(`SELECT count() FROM ${tables.view} FORMAT TabSeparated`)).trim());
    assert.equal(count, 5);
  } finally { await cleanup(); }
});

test("switch requires verification, preserves backup, and rollback keeps post-switch records without deleting tables", { skip }, async () => {
  const { ch, settings, tables, cleanup } = await setup("switch");
  try {
    const rows = [1, 2, 3].map(i => row(i, JSON.stringify({ image: base64(30 + i), n: i }), "sess-switch"));
    await ch.insert(tables.source, COLS, rows);
    const mig = new Migrator({ ch, settings });
    await mig.prepare({ ch, settings });
    await mig.backfill({ ch, settings, batchRows: 2, lookbackMs: 0 });
    // New source row after backfill: switch must refuse until reconciled.
    const lateSource = row(4, JSON.stringify({ image: base64(40) }), "sess-switch");
    await ch.insert(tables.source, COLS, [lateSource]);
    await assert.rejects(mig.switch({ ...fence(), ch, settings }), /verification required|verify|changed/);
    assert.equal(await mig.tableEngine(tables.source), "MergeTree");
    await mig.backfill({ ch, settings, batchRows: 2, lookbackMs: 0 });
    const v = await mig.verify({ ch, settings });
    assert.equal(v.ok, true, JSON.stringify(v));
    await assert.rejects(mig.switch({ ch, settings }), /writers-fenced/);
    await assert.rejects(mig.switch({ ch, settings, writersFenced: true, visibilityWitness: ch }), /distinct reader/);
    assert.equal((await mig.readControl())?.mode, "inline");
    const sw = await mig.switch({ ...fence(), ch, settings });
    assert.equal(sw.post.ok, true);
    assert.equal(await mig.tableEngine(tables.source), "View");
    assert.equal(await mig.tableEngine(sw.backup), "MergeTree");
    if (process.env.PAG_TEST_READER) {
      const reader = new ClickHouseClient({
        url: url!, user: process.env.PAG_TEST_READER,
        password: readFileSync(process.env.PAG_TEST_READER_PASSWORD_FILE!, "utf8").trim(),
      });
      const n = await reader.query(`SELECT countIf(positionCaseInsensitive(req_body, 'image') > 0) FROM ${tables.source}`, 10_000);
      assert.equal(Number(n), 4);
      await assert.rejects(reader.query(`SELECT count() FROM ${tables.attachments}`), /Code: 497/);
      await assert.rejects(reader.query(`SELECT count() FROM ${tables.requests}`), /Code: 497/);
    }
    // Post-switch new rows live only in the deduplicated base table.
    const newBodies: string[] = [];
    const newRows: Record<string, unknown>[] = [];
    for (let i = 0; i < 3; i++) {
      const body = JSON.stringify({ image: base64(50 + i), post: i });
      newBodies.push(body);
      const enc = encodeAttachmentBody(body, { sessionId: "sess-post", minBytes: 64 });
      await ch.insert(tables.attachments, ["session_id", "hash", "length", "data"], enc.attachments.map(a => ({ session_id: "sess-post", hash: a.hash, length: a.length, data: a.data })));
      newRows.push({ ...row(5 + i, enc.encoded, "sess-post"), id: `00000000-0000-4000-8000-${String(50 + i).padStart(12, "0")}`, _req_body_dedup: 1 });
    }
    await ch.insert(tables.requests, [...COLS, "_req_body_dedup"], newRows);
    // Inject a rollback copy failure after one batch; rerun must resume without duplicates.
    let copyFailures = 0;
    ch.failQuery = sql => {
      if (sql.startsWith(`INSERT INTO ${sw.backup}`) && copyFailures++ === 1) return true;
      return false;
    };
    await assert.rejects(mig.rollback({ ...fence(), ch, settings, batchRows: 1 }), /injected query failure/);
    ch.failQuery = null;
    const rb = await mig.rollback({ ...fence(), ch, settings, batchRows: 1 });
    assert.equal(rb.verify.ok, true, JSON.stringify(rb.verify));
    assert.equal(await mig.tableEngine(tables.source), "MergeTree");
    const activeCount = Number((await ch.query(`SELECT count() FROM ${tables.source} FORMAT TabSeparated`)).trim());
    assert.equal(activeCount, rows.length + 1 + newRows.length);
    for (let i = 0; i < newBodies.length; i++) {
      const id = String(newRows[i].id);
      const got = await ch.query(`SELECT req_body FROM ${tables.source} WHERE id = toUUID('${id}') FORMAT TabSeparatedRaw`);
      assert.equal(got.replace(/\n$/, ""), newBodies[i]);
    }
    // No deletion: deduplicated base, attachments and archived view remain queryable.
    assert.ok(await mig.tableEngine(tables.requests));
    assert.ok(await mig.tableEngine(tables.attachments));
    assert.ok(await mig.tableEngine(rb.archiveView));
    assert.ok((await ch.query(`SELECT count() FROM ${rb.archiveView} FORMAT TabSeparated`)).trim().length > 0);
  } finally { await cleanup(); }
});

class HookClient extends FaultyClient {
  beforeExchange?: () => Promise<void>;
  afterExchange?: () => Promise<void>;
  override async query(sql: string, timeoutMs?: number): Promise<string> {
    const isExchange = sql.startsWith("EXCHANGE TABLES");
    if (isExchange && this.beforeExchange) await this.beforeExchange();
    const out = await super.query(sql, timeoutMs);
    if (isExchange && this.afterExchange) await this.afterExchange();
    return out;
  }
}

test("concurrent migrators are excluded by the atomic migration lock", { skip }, async () => {
  const { ch, settings, tables, cleanup } = await setup("lock");
  try {
    await ch.insert(tables.source, COLS, [row(1, JSON.stringify({ image: base64(61) }), "sess-lock")]);
    const mig1 = new Migrator({ ch, settings });
    await mig1.prepare({ ch, settings });
    const c1 = new FaultyClient({ url: url!, user, password });
    const c2 = new FaultyClient({ url: url!, user, password });
    const m1 = new Migrator({ ch: c1, settings });
    const m2 = new Migrator({ ch: c2, settings });
    const results = await Promise.allSettled([
      m1.backfill({ ch: c1, settings, batchRows: 1, lookbackMs: 0 }),
      m2.backfill({ ch: c2, settings, batchRows: 1, lookbackMs: 0 }),
    ]);
    assert.equal(results.filter(r => r.status === "fulfilled").length, 1, JSON.stringify(results));
    assert.equal(results.filter(r => r.status === "rejected").length, 1);
    const v = await mig1.verify({ ch, settings });
    assert.equal(v.ok, true, JSON.stringify(v));
  } finally { await cleanup(); }
});

test("reconcileMissing copies an old-timestamp row even with zero lookback", { skip }, async () => {
  const { ch, settings, tables, cleanup } = await setup("oldts");
  try {
    await ch.insert(tables.source, COLS, [row(1, JSON.stringify({ image: base64(62) }), "sess-oldts")]);
    const mig = new Migrator({ ch, settings });
    await mig.prepare({ ch, settings });
    await mig.backfill({ ch, settings, batchRows: 1, lookbackMs: 0 });
    const old = row(2, JSON.stringify({ image: base64(63), old: true }), "sess-oldts", { ts: "2019-01-01 00:00:00.000" });
    await ch.insert(tables.source, COLS, [old]);
    const second = await mig.backfill({ ch, settings, batchRows: 1, lookbackMs: 0 });
    assert.equal(second.rows >= 1, true);
    const count = Number((await ch.query(`SELECT count() FROM ${tables.view} FORMAT TabSeparated`)).trim());
    assert.equal(count, 2);
    const got = await ch.query(`SELECT req_body FROM ${tables.view} WHERE id = toUUID('${String(old.id)}') FORMAT TabSeparatedRaw`);
    assert.equal(got.replace(/\n$/, ""), String(old.req_body));
    assert.equal((await mig.verify({ ch, settings })).ok, true);
  } finally { await cleanup(); }
});

test("switch is recoverable after failure before and after atomic EXCHANGE, and catches late writes", { skip }, async () => {
  const { ch, settings, tables, cleanup } = await setup("switch_recover");
  try {
    const initial = [1, 2].map(i => row(i, JSON.stringify({ image: base64(70 + i), n: i }), "sess-switch"));
    await ch.insert(tables.source, COLS, initial);
    const mig = new Migrator({ ch, settings });
    await mig.prepare({ ch, settings });
    await mig.backfill({ ch, settings, batchRows: 1, lookbackMs: 0 });
    assert.equal((await mig.verify({ ch, settings })).ok, true);
    // Failure before EXCHANGE: operation restores inline control mode; retry requires verify.
    const hookBefore = new HookClient({ url: url!, user, password });
    hookBefore.beforeExchange = async () => { throw new Error("injected before exchange"); };
    const mBefore = new Migrator({ ch: hookBefore, settings });
    await assert.rejects(mBefore.switch({ ...fence(), ch: hookBefore, settings, drainMs: 0 }), /injected before exchange/);
    assert.equal(await mig.tableEngine(tables.source), "MergeTree");
    assert.equal((await mig.readControl())?.mode, "inline");
    await assert.rejects(mig.switch({ ...fence(), ch, settings, drainMs: 0 }), /verification required|verified/);
    // Verify again, then inject a late write after EXCHANGE but before finalization.
    assert.equal((await mig.verify({ ch, settings })).ok, true);
    const late = row(3, JSON.stringify({ image: base64(73), late: "after" }), "sess-switch");
    const hookAfter = new HookClient({ url: url!, user, password });
    hookAfter.afterExchange = async () => {
      const plain = new ClickHouseClient({ url: url!, user, password });
      await plain.insert(tables.view, COLS, [late]);
      throw new Error("injected after exchange");
    };
    const mAfter = new Migrator({ ch: hookAfter, settings });
    await assert.rejects(mAfter.switch({ ...fence(), ch: hookAfter, settings, drainMs: 0 }), /injected after exchange/);
    assert.equal(await mig.tableEngine(tables.source), "View");
    assert.equal(await mig.tableEngine(tables.view), "MergeTree");
    // Retry completes post-exchange reconciliation and full verification.
    const sw = await mig.switch({ ...fence(), ch, settings, drainMs: 0 });
    assert.equal(sw.post.ok, true);
    const cnt = Number((await ch.query(`SELECT count() FROM ${tables.source} FORMAT TabSeparated`)).trim());
    assert.equal(cnt, 3);
    const lateBody = await ch.query(`SELECT req_body FROM ${tables.source} WHERE id = toUUID('${String(late.id)}') FORMAT TabSeparatedRaw`);
    assert.equal(lateBody.replace(/\n$/, ""), String(late.req_body));
    const ctl = await mig.readControl();
    assert.equal(ctl?.mode, "dedup");
    assert.equal(ctl?.active_table, tables.requests);
    assert.equal((await mig.getState())?.phase, "switched");
  } finally { await cleanup(); }
});

test("rollback is recoverable after atomic EXCHANGE and preserves post-switch records", { skip }, async () => {
  const { ch, settings, tables, cleanup } = await setup("rollback_recover");
  try {
    await ch.insert(tables.source, COLS, [row(1, JSON.stringify({ image: base64(80) }), "sess-rb")]);
    const mig = new Migrator({ ch, settings });
    await mig.prepare({ ch, settings });
    await mig.backfill({ ch, settings, batchRows: 1, lookbackMs: 0 });
    assert.equal((await mig.verify({ ch, settings })).ok, true);
    ch.failInsert = (table, rows) => table === settings.controlTable && rows[0].mode === "dedup";
    await assert.rejects(mig.switch({ ...fence(), ch, settings, drainMs: 0 }), /injected insert failure/);
    assert.equal((await mig.readControl())?.mode, "switching");
    ch.failInsert = null;
    const sw = await mig.switch({ ...fence(), ch, settings, drainMs: 0 });
    assert.equal(sw.post.ok, true);
    const generation = (await mig.readControl())!.generation;
    const guarded = writerInsert(mig.names, tables.requests, generation, true);
    const newBody = JSON.stringify({ image: base64(81), post: "rollback" });
    const enc = encodeAttachmentBody(newBody, { sessionId: "sess-rb-new", minBytes: 64 });
    await ch.insert(tables.attachments, ["session_id", "hash", "length", "data"], enc.attachments.map(a => ({ session_id: "sess-rb-new", hash: a.hash, length: a.length, data: a.data })));
    const newRow = { ...row(2, enc.encoded, "sess-rb-new"), id: "00000000-0000-4000-8000-000000000222", _req_body_dedup: 1 };
    await ch.query(guarded + "\n" + JSON.stringify(newRow));

    const hookAfter = new HookClient({ url: url!, user, password });
    hookAfter.beforeExchange = async () => { throw new Error("injected before rollback exchange"); };
    const before = new Migrator({ ch: hookAfter, settings });
    await assert.rejects(before.rollback({ ...fence(), ch: hookAfter, settings, drainMs: 0 }), /injected before rollback exchange/);
    assert.equal(await mig.tableEngine(tables.source), "View");
    assert.equal((await mig.readControl())?.mode, "switching");
    hookAfter.beforeExchange = undefined;
    hookAfter.afterExchange = async () => { throw new Error("injected after rollback exchange"); };
    const mAfter = new Migrator({ ch: hookAfter, settings });
    await assert.rejects(mAfter.rollback({ ...fence(), ch: hookAfter, settings, batchRows: 1, drainMs: 0 }), /injected after rollback exchange/);
    assert.equal(await mig.tableEngine(tables.source), "MergeTree");
    assert.equal(await mig.tableEngine(tables.view), "View");
    assert.equal((await mig.getState())?.phase, "rolling_back");
    ch.failInsert = (table, rows) => table === settings.controlTable && rows[0].mode === "inline";
    await assert.rejects(mig.rollback({ ...fence(), ch, settings, batchRows: 1, drainMs: 0 }), /injected insert failure/);
    assert.equal((await mig.readControl())?.mode, "switching");
    ch.failInsert = null;
    const rb = await mig.rollback({ ...fence(), ch, settings, batchRows: 1, drainMs: 0 });
    assert.equal(rb.verify.ok, true, JSON.stringify(rb.verify));
    const cnt = Number((await ch.query(`SELECT count() FROM ${tables.source} FORMAT TabSeparated`)).trim());
    assert.equal(cnt, 2);
    const got = await ch.query(`SELECT req_body FROM ${tables.source} WHERE id = toUUID('${String(newRow.id)}') FORMAT TabSeparatedRaw`);
    assert.equal(got.replace(/\n$/, ""), newBody);
    const ctl = await mig.readControl();
    assert.equal(ctl?.mode, "inline");
    assert.equal(ctl?.active_table, tables.source);
    assert.equal((await mig.getState())?.phase, "rolled_back");
    assert.ok(ctl!.generation > generation);
    await assert.rejects(ch.query(guarded + "\n" + JSON.stringify(row(9, "stale", "blocked"))), /inactive writer generation/);
    assert.equal(Number(await ch.query(`SELECT count() FROM ${tables.requests} FINAL`)), 2);
  } finally { await cleanup(); }
});

test("arbitrary String bytes including 0xff survive backfill, view, switch and rollback", { skip }, async () => {
  const { ch, settings, tables, cleanup } = await setup("bytes");
  try {
    const bin = (...xs: number[]) => Buffer.from(xs).toString("latin1");
    const session = "sess-" + bin(0xff, 0x00, 0x09);
    const image = base64(90);
    const validBody = JSON.stringify({ image: "data:image/png;base64," + image, note: "ok" });
    const binaryBody = bin(0x7b, 0x22, 0x78, 0x22, 0x3a, 0x22, 0xff, 0x00, 0x22, 0x7d); // invalid JSON with 0xff and NUL
    const resBinary = bin(0x00, 0xff, 0x09, 0x0a, 0x0d, 0x5c, 0x7f, 0x80);
    const headersBinary = JSON.stringify({ binary: bin(0xff, 0x09, 0x0a, 0x00, 0x5c) });
    const r1 = row(1, validBody, session, { req_headers: headersBinary, res_headers: headersBinary, res_body: resBinary, path: "/v1/" + bin(0xff) });
    const r2 = row(2, binaryBody, session, { req_headers: headersBinary, res_headers: headersBinary, res_body: resBinary });
    await ch.insertTSV(tables.source, COLS, [r1, r2]);
    const mig = new Migrator({ ch, settings });
    await mig.prepare({ ch, settings });
    await mig.backfill({ ch, settings, batchRows: 1, lookbackMs: 0 });
    const v = await mig.verify({ ch, settings });
    assert.equal(v.ok, true, JSON.stringify(v));
    const sw = await mig.switch({ ...fence(), ch, settings, drainMs: 0 });
    assert.equal(sw.post.ok, true);
    const hexExpected = (s: string) => Buffer.from(s, "latin1").toString("hex").toLowerCase();
    for (const r of [r1, r2]) {
      const got = await ch.query(`SELECT hex(req_body), hex(req_headers), hex(res_body), hex(res_headers), hex(session_id), hex(path) FROM ${tables.source} WHERE id = toUUID('${String(r.id)}') FORMAT TabSeparatedRaw`);
      const fields = got.replace(/\n$/, "").split("\t").map(x => x.toLowerCase());
      assert.equal(fields[0], hexExpected(String(r.req_body)));
      assert.equal(fields[1], hexExpected(String(r.req_headers)));
      assert.equal(fields[2], hexExpected(String(r.res_body)));
      assert.equal(fields[3], hexExpected(String(r.res_headers)));
      assert.equal(fields[4], hexExpected(String(r.session_id)));
      assert.equal(fields[5], hexExpected(String(r.path)));
    }
    // Post-switch row also has binary bytes; rollback must preserve it inline.
    const enc = encodeAttachmentBody(JSON.stringify({ image: base64(91) }), { sessionId: "sess-post", minBytes: 64 });
    await ch.insertTSV(tables.attachments, ["session_id", "hash", "length", "data"], enc.attachments.map(a => ({ session_id: "sess-post", hash: a.hash, length: a.length, data: a.data })));
    const postRow = { ...row(3, enc.encoded, "sess-post"), id: "00000000-0000-4000-8000-000000000333", _req_body_dedup: 1, req_headers: headersBinary, res_body: resBinary };
    await ch.insertTSV(tables.requests, [...COLS, "_req_body_dedup"], [postRow]);
    const rb = await mig.rollback({ ...fence(), ch, settings, batchRows: 1, drainMs: 0 });
    assert.equal(rb.verify.ok, true, JSON.stringify(rb.verify));
    const gotPost = await ch.query(`SELECT hex(req_headers), hex(res_body), hex(req_body) FROM ${tables.source} WHERE id = toUUID('${String(postRow.id)}') FORMAT TabSeparatedRaw`);
    const [hp, hr, hb] = gotPost.replace(/\n$/, "").split("\t").map(x => x.toLowerCase());
    assert.equal(hp, hexExpected(headersBinary));
    assert.equal(hr, hexExpected(resBinary));
    assert.equal(hb, hexExpected(JSON.stringify({ image: base64(91) })));
  } finally { await cleanup(); }
});

test("view detects missing and corrupt attachment content in SQL and recovers after negative cache invalidation", { skip }, async () => {
  const { ch, settings, tables, cleanup } = await setup("corrupt");
  try {
    const body = JSON.stringify({ image: base64(95) });
    const enc = encodeAttachmentBody(body, { sessionId: "sess-corrupt", minBytes: 64 });
    const src = row(1, body, "sess-corrupt");
    await ch.insertTSV(tables.source, COLS, [src]);
    const mig = new Migrator({ ch, settings });
    await mig.prepare({ ch, settings });
    await mig.backfill({ ch, settings, batchRows: 1, lookbackMs: 0 });
    // Insert a row referencing a missing attachment marker directly into the base table.
    const malformed = row(8, "prefix\0" + enc.attachments[0].hash + ":" + enc.attachments[0].length, "sess-corrupt", { _req_body_dedup: 1 });
    await ch.insertTSV(tables.requests, [...COLS, "_req_body_dedup"], [malformed]);
    await assert.rejects(ch.query(`SELECT req_body FROM ${tables.view} WHERE id = toUUID('${malformed.id}')`), /Code: 395/);
    // Repair this failure independently, so it cannot mask the missing-key check.
    await ch.insertTSV(tables.requests, [...COLS, "_req_body_dedup"], [{ ...malformed, req_body: enc.encoded }]);
    assert.equal(Number(await ch.query(`SELECT countIf(req_body != '') FROM ${tables.view}`)), 2);
    const missingData = "A".repeat(12);
    const missingHash = createHash("sha256").update(missingData, "utf8").digest("hex");
    const missingBody = "prefix\0" + missingHash + ":12\0suffix";
    const missingRow = { ...row(2, missingBody, "sess-corrupt"), id: "00000000-0000-4000-8000-000000000444", _req_body_dedup: 1 };
    await ch.insertTSV(tables.requests, [...COLS, "_req_body_dedup"], [missingRow]);
    await assert.rejects(ch.query(`SELECT req_body FROM ${tables.view} WHERE id = toUUID('${String(missingRow.id)}') FORMAT TabSeparatedRaw`), /missing attachment or corrupt attachment/);
    // Negative cache: inserting the missing attachment and reloading the dictionary must fix it immediately.
    await ch.insertTSV(tables.attachments, ["session_id", "hash", "length", "data"], [{ session_id: "sess-corrupt", hash: missingHash, length: 12, data: missingData }]);
    await ch.query(`SYSTEM RELOAD DICTIONARY ${tables.dict}`);
    const restored = (await ch.queryTSVAll(`SELECT req_body FROM ${tables.view} WHERE id = toUUID('${String(missingRow.id)}') FORMAT TabSeparated`))[0][0];
    assert.equal(restored, "prefix" + "A".repeat(12) + "suffix");
    // Corrupt content with the same key/length: dictionary reload must expose the SHA-256 mismatch.
    const corruptData = "B".repeat(12);
    await ch.insertTSV(tables.attachments, ["session_id", "hash", "length", "data", "inserted_at"], [{ session_id: "sess-corrupt", hash: missingHash, length: 12, data: corruptData, inserted_at: "2030-01-01 00:00:00.000" }]);
    await ch.query(`SYSTEM RELOAD DICTIONARY ${tables.dict}`);
    await assert.rejects(ch.query(`SELECT req_body FROM ${tables.view} WHERE id = toUUID('${String(missingRow.id)}') FORMAT TabSeparatedRaw`), /missing attachment or corrupt attachment/);
  } finally { await cleanup(); }
});
