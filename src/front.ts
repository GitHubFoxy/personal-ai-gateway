/**
 * PAG front: sits in front of CLIProxyAPI, records every POST to ClickHouse,
 * and serves /v1/decisions itself (CLIProxyAPI has no Decisions API).
 * Config: JSON file from $PAG_FRONT_CONFIG (see config.example.json).
 */
import http from "node:http";
import { randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { canTranslate, normalizeDecisions, parseDecision, toProviderDecision } from "./decisions.ts";
import { redactHeaders, sessionId } from "./capture.ts";
import { encodeAttachmentBody } from "./attachments.ts";
import { checkedEndpoint, clickHouseError, writerInsert, DEDUP_COLUMN, storageNames, type AttachmentSettings, type StorageNames } from "./storage.ts";
import { filterModelList, givenKey, plan, resolveKey, type ClientKey, type Prefixes, type Scope, type Settings } from "./routing.ts";
import { loadSettings, saveSettings, validateSettings } from "./settings.ts";
import { handleAdmin, type AdminCfg } from "./admin.ts";
import { queryLogs, type LogQuery } from "./logs.ts";
import { Spool, type SpoolEntry, type SpoolRow } from "./spool.ts";

type Route = { name: string; protocol: "systemone" | "openai"; url: string; keyFile: string; model: string; omitModel?: boolean; enabled?: boolean };
type SpoolConfig = {
  enabled?: boolean;
  dir?: string;
  maxBytes?: number;
  responseCaptureBytes?: number;
  maxEntries?: number;
  insertTimeoutMs?: number;
  shutdownTimeoutMs?: number;
  backpressureTimeoutMs?: number;
  flushIntervalMs?: number;
};
type Config = {
  listen: { host: string; port: number };
  upstream: string;
  clientKeyFile: string;
  /** Extra client keys limited to one model family; clientKeyFile stays the full-access key. */
  clientKeys?: { name: string; scope: Scope; file: string }[];
  /** Provider name -> CLIProxyAPI credential prefix. The first provider is the default. */
  providers: Prefixes;
  settingsFile: string;
  admin: AdminCfg;
  clickhouse: { url: string; user: string; passFile: string; readUser?: string; readPassFile?: string };
  attachments?: AttachmentSettings;
  spool?: SpoolConfig;
  decisions: { alias: string; routes: Route[] };
};

const configPath = process.env.PAG_FRONT_CONFIG ?? "config.json";
const cfg: Config = JSON.parse(readFileSync(configPath, "utf8"));
const secret = (f: string) => readFileSync(f, "utf8").trim();
const clientKey = Buffer.from(secret(cfg.clientKeyFile));
checkedEndpoint(cfg.clickhouse.url);
const chPass = secret(cfg.clickhouse.passFile);
const clientKeys: ClientKey[] = [
  { name: "legacy", scope: "all", key: clientKey },
  ...(cfg.clientKeys ?? []).map(k => ({ name: k.name, scope: k.scope, key: Buffer.from(secret(k.file)) })),
];
for (const k of clientKeys) {
  if (!["all", "claude", "gemini", "codex"].includes(k.scope)) throw new Error(`client key ${k.name}: bad scope ${k.scope}`);
  if (k.key.length < 32) throw new Error(`client key ${k.name} is too short`);
  if (clientKeys.some(o => o !== k && o.key.equals(k.key))) throw new Error(`client key ${k.name} duplicates another key`);
}
let settings: Settings = loadSettings(cfg.settingsFile, cfg.providers);
console.log("provider settings:", JSON.stringify(settings));
const csrf = randomBytes(32).toString("base64url");
const attachmentCfg = cfg.attachments?.deduplicate ? cfg.attachments : null;
const attachNames: StorageNames | null = attachmentCfg ? storageNames(attachmentCfg) : null;
const inlineNames = storageNames(cfg.attachments ?? {});
if (attachmentCfg && attachNames) {
  if (attachNames.requests === attachNames.source) throw new Error("attachments.requestsTable must differ from sourceTable");
  if (attachmentCfg.minBytes !== undefined && (!Number.isInteger(attachmentCfg.minBytes) || attachmentCfg.minBytes < 4)) throw new Error("attachments.minBytes must be an integer >= 4");
  if (attachmentCfg.maxAttachments !== undefined && (!Number.isInteger(attachmentCfg.maxAttachments) || attachmentCfg.maxAttachments < 1)) throw new Error("attachments.maxAttachments must be a positive integer");
  if (attachmentCfg.maxMarkers !== undefined && (!Number.isInteger(attachmentCfg.maxMarkers) || attachmentCfg.maxMarkers < 1)) throw new Error("attachments.maxMarkers must be a positive integer");
}
const durable = cfg.spool !== undefined && cfg.spool.enabled !== false;
const spoolCfg = cfg.spool ?? {};
const spool = new Spool({
  dir: durable ? resolve(spoolCfg.dir ?? resolve(dirname(configPath), "spool")) : undefined,
  maxBytes: spoolCfg.maxBytes ?? 1024 * 1024 * 1024,
  maxEntries: spoolCfg.maxEntries ?? 10_000,
});
const INSERT_TIMEOUT_MS = spoolCfg.insertTimeoutMs ?? 30_000;
const SHUTDOWN_TIMEOUT_MS = spoolCfg.shutdownTimeoutMs ?? 30_000;
const BACKPRESSURE_TIMEOUT_MS = spoolCfg.backpressureTimeoutMs ?? 10_000;
const FLUSH_INTERVAL_MS = spoolCfg.flushIntervalMs ?? 2000;
for (const [name, value] of Object.entries({ INSERT_TIMEOUT_MS, SHUTDOWN_TIMEOUT_MS, BACKPRESSURE_TIMEOUT_MS, FLUSH_INTERVAL_MS })) {
  if (!Number.isSafeInteger(value) || value < 1 || value > 2_147_483_647) throw new Error(`spool.${name} must be positive`);
}

const adminCtx = {
  cfg: cfg.admin, csrf, prefixes: cfg.providers,
  keys: [{ name: "legacy", scope: "all", file: cfg.clientKeyFile }, ...(cfg.clientKeys ?? []).map(k => ({ name: k.name, scope: k.scope, file: k.file }))],
  getSettings: () => settings,
  async listLogs(query: LogQuery) {
    if (!cfg.clickhouse.readUser || !cfg.clickhouse.readPassFile) throw new Error("ClickHouse read access is not configured");
    return queryLogs({ url: cfg.clickhouse.url, user: cfg.clickhouse.readUser, password: secret(cfg.clickhouse.readPassFile) }, query);
  },
  update(patch: Record<string, unknown>, who: string): Settings {
    const next = validateSettings({ ...settings, ...patch }, cfg.providers);
    saveSettings(cfg.settingsFile, next);
    console.log(`provider settings changed by ${who}: ${JSON.stringify(settings)} -> ${JSON.stringify(next)}`);
    return (settings = next);
  },
  async listModels() {
    const r = await fetch(new URL("/v1/models", upstream), { headers: { authorization: `Bearer ${clientKey.toString()}` }, signal: AbortSignal.timeout(10_000) });
    if (!r.ok) throw new Error(`CLIProxyAPI /v1/models HTTP ${r.status}`);
    return ((await r.json()) as { data: { id: string; owned_by?: string }[] }).data;
  },
};
const routes = cfg.decisions.routes.filter(r => r.enabled !== false).map(r => ({ ...r, key: secret(r.keyFile) }));
const upstream = new URL(cfg.upstream);
const BODY_CAP = 32 * 1024 * 1024; // stored per body; forwarding is never truncated

// A deliberately small spool must still be able to admit normal requests.
// Fix the cap once, never change it in response to concurrent traffic.
const defaultResponseCap = Math.max(1, Math.min(BODY_CAP, Math.floor((spool.maxBytes - 256 * 1024) / 12)));
const RESPONSE_CAP = spoolCfg.responseCaptureBytes ?? defaultResponseCap;
if (!Number.isSafeInteger(RESPONSE_CAP) || RESPONSE_CAP < 1 || RESPONSE_CAP > BODY_CAP) {
  throw new Error("invalid spool.responseCaptureBytes");
}
// Covers status/timing fields, bounded response headers (including double JSON
// escaping) and diagnostics. The full request is measured after routing.
const RESPONSE_RESERVE = RESPONSE_CAP * 6 + 256 * 1024;
if (RESPONSE_CAP < BODY_CAP) console.warn(`response capture limited to ${RESPONSE_CAP} bytes by spool configuration`);
if (RESPONSE_RESERVE >= spool.maxBytes) console.error("spool too small for admission; POSTs will be refused");

type Row = SpoolRow;
const queue: SpoolEntry[] = [...spool.entries];

function chUrl(query: string): string {
  const u = new URL(cfg.clickhouse.url);
  u.searchParams.set("query", query);
  u.searchParams.set("async_insert", "0");
  u.searchParams.set("wait_end_of_query", "1");
  // A retry probe cannot overtake the original INSERT after a lost HTTP response.
  u.searchParams.set("session_id", "pag-writer-" + inlineNames.source);
  if (query.startsWith("INSERT INTO")) u.searchParams.set("query_id", "pag-write-" + inlineNames.source + "-" + randomUUID());
  if (!u.searchParams.has("date_time_input_format")) u.searchParams.set("date_time_input_format", "best_effort");
  return u.toString();
}

async function queryText(sql: string, timeoutMs = INSERT_TIMEOUT_MS): Promise<string> {
  const r = await fetch(chUrl(sql), {
    method: "POST",
    redirect: "error",
    headers: { "X-ClickHouse-User": cfg.clickhouse.user, "X-ClickHouse-Key": chPass },
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!r.ok) throw await clickHouseError(r);
  return await r.text();
}

async function insertRows(table: string, rows: Row[]): Promise<void> {
  if (!rows.length) return;
  const r = await fetch(chUrl(writerInsert(inlineNames, table, schemaGeneration, !!attachmentCfg)), {
    method: "POST",
    redirect: "error",
    headers: { "X-ClickHouse-User": cfg.clickhouse.user, "X-ClickHouse-Key": chPass },
    body: rows.map(x => JSON.stringify(x)).join("\n"),
    signal: AbortSignal.timeout(INSERT_TIMEOUT_MS),
  });
  if (!r.ok) throw await clickHouseError(r);
}

function sqlStr(s: string): string {
  return "'" + s.replace(/\\/g, "\\\\").replace(/'/g, "\\'") + "'";
}

type Control = { mode: string; generation: number; active_table: string; source_table?: string; requests_table?: string };
let schemaGeneration: number | null = null;

async function readControl(): Promise<Control | null> {
  if (!cfg.attachments) return null;
  const table = inlineNames.control;
  const [db, source] = inlineNames.source.split(".");
  try {
    const text = await queryText(`SELECT mode, generation, active_table, source_table, requests_table, attachments_table, view_table, dictionary_table,
      (SELECT engine FROM system.tables WHERE database = '${db}' AND name = '${source}') AS source_engine
      FROM ${table} FINAL WHERE name = 'storage' ORDER BY updated_at DESC LIMIT 1 FORMAT JSONEachRow`, 5000);
    const line = text.split("\n").find(Boolean);
    if (!line) return null;
    const row = JSON.parse(line) as Record<string, unknown>;
    if (!Number.isSafeInteger(Number(row.generation)) || Number(row.generation) < 0 ||
        row.source_table !== inlineNames.source || row.requests_table !== inlineNames.requests ||
        row.attachments_table !== inlineNames.attachments || row.view_table !== inlineNames.view ||
        row.dictionary_table !== inlineNames.dict) throw new Error("storage control does not match configuration");
    if ((row.mode === "dedup" && row.source_engine !== "View") ||
        (row.mode === "inline" && row.source_engine !== "MergeTree")) throw new Error("inactive storage schema: source engine mismatch");
    return { mode: String(row.mode), generation: Number(row.generation), active_table: String(row.active_table), source_table: String(row.source_table), requests_table: String(row.requests_table) };
  } catch (e) {
    const msg = (e as Error).message;
    if (/UNKNOWN_TABLE|doesn't exist|unknown table/i.test(msg)) return null;
    throw e;
  }
}

async function assertSchemaAtStartup(): Promise<void> {
  if (!cfg.attachments) return;
  const ctl = await readControl().catch(e => {
    // Before prepare, disabled capture must still start during a database outage.
    if (!attachmentCfg && (e instanceof TypeError || e instanceof DOMException)) return null;
    throw e;
  });
  if (!ctl) {
    if (attachmentCfg) throw new Error("storage control table is missing; run migration prepare and switch first");
    return; // legacy inline setup before prepare
  }
  if (attachmentCfg) {
    if (ctl.mode !== "dedup" || ctl.active_table !== attachNames!.requests) throw new Error(`inactive storage schema: expected dedup/${attachNames!.requests}, got ${ctl.mode}/${ctl.active_table}`);
  } else {
    if (ctl.mode !== "inline" || ctl.active_table !== inlineNames.source) throw new Error(`inactive storage schema: expected inline/${inlineNames.source}, got ${ctl.mode}/${ctl.active_table}`);
  }
  schemaGeneration = ctl.generation;
}

async function schemaForWrite(): Promise<"ok" | "pause"> {
  if (!cfg.attachments) return "ok";
  const ctl = await readControl();
  if (!ctl) {
    if (attachmentCfg || schemaGeneration !== null) throw new Error("storage control table is missing");
    return "ok";
  }
  if (ctl.mode === "switching") return "pause";
  if (attachmentCfg) {
    if (ctl.mode !== "dedup" || ctl.active_table !== attachNames!.requests) throw new Error(`inactive storage schema: refusing dedup write into ${ctl.mode}/${ctl.active_table}`);
  } else {
    if (ctl.mode !== "inline" || ctl.active_table !== inlineNames.source) throw new Error(`inactive storage schema: refusing inline write into ${ctl.mode}/${ctl.active_table}`);
  }
  if (schemaGeneration === null) schemaGeneration = ctl.generation;
  if (schemaGeneration !== null && ctl.generation !== schemaGeneration) throw new Error("storage generation changed; restart pag-front");
  return "ok";
}

function chunkRows(rows: Row[], maxBytes = 8 * 1024 * 1024): Row[][] {
  const chunks: Row[][] = [];
  let cur: Row[] = [], bytes = 0;
  for (const row of rows) {
    const n = Buffer.byteLength(JSON.stringify(row), "utf8") + 1;
    if (cur.length && bytes + n > maxBytes) { chunks.push(cur); cur = []; bytes = 0; }
    cur.push(row); bytes += n;
  }
  if (cur.length) chunks.push(cur);
  return chunks;
}

function attachmentStorageKey(session: string, hash: string, length: number): string {
  return `${session}\0${hash}:${length}`;
}

async function lookupValidAttachments(table: string, attachments: Map<string, { session_id: string; hash: string; length: number; data: string }>, dictionary?: string): Promise<Set<string>> {
  const valid = new Set<string>();
  if (!attachments.size) return valid;
  const hashes = [...new Set([...attachments.values()].map(a => a.hash))];
  if (hashes.length > 500) throw new Error("attachment lookup batch too large");
  const data = dictionary ? `dictGetOrDefault('${dictionary}', 'data', (session_id, hash, length), '')` : "data";
  const sql = `SELECT session_id, hash, length, length(${data}) AS dlen, lower(hex(SHA256(${data}))) AS chash
    FROM ${table} FINAL WHERE hash IN (${hashes.map(sqlStr).join(",")}) FORMAT JSONEachRow`;
  const text = await queryText(sql);
  for (const line of text.split("\n")) {
    if (!line.trim()) continue;
    const row = JSON.parse(line) as Record<string, unknown>;
    const session = String(row.session_id);
    const hash = String(row.hash);
    const length = Number(row.length);
    const key = attachmentStorageKey(session, hash, length);
    if (!attachments.has(key)) continue;
    if (Number(row.dlen) === length && String(row.chash).toLowerCase() === hash.toLowerCase()) valid.add(key);
  }
  return valid;
}

function chunkById(entries: { entry: SpoolEntry; row: Row }[], maxIds = 256): { entry: SpoolEntry; row: Row }[][] {
  const out: { entry: SpoolEntry; row: Row }[][] = [];
  for (let i = 0; i < entries.length; i += maxIds) out.push(entries.slice(i, i + maxIds));
  return out;
}

async function filterExistingRequests(table: string, prepared: { entry: SpoolEntry; row: Row }[]): Promise<{ entry: SpoolEntry; row: Row }[]> {
  if (!durable) return prepared;
  const checked = prepared.filter(p => p.entry.needsCheck);
  if (!checked.length) return prepared;
  const existing = new Set<string>();
  for (const chunk of chunkById(checked)) {
    const ids = chunk.map(p => String(p.row.id));
    for (const id of ids) if (!/^[0-9a-f-]{36}$/i.test(id)) throw new Error("invalid request id in spool");
    const text = await queryText(`SELECT DISTINCT toString(id) AS id FROM ${table} WHERE id IN (${ids.map(id => `toUUID('${id}')`).join(",")}) FORMAT TabSeparated`);
    for (const line of text.split("\n")) if (line.trim()) existing.add(line.trim());
  }
  const remaining: { entry: SpoolEntry; row: Row }[] = [];
  for (const p of prepared) {
    if (p.entry.needsCheck && existing.has(String(p.row.id))) { spool.ack(p.entry); continue; }
    remaining.push(p);
  }
  return remaining;
}

type HandleResult = { ok: boolean; failed: SpoolEntry[]; pause?: boolean };
type Prepared = { entry: SpoolEntry; original: Row; row: Row; dedup: boolean };

async function handleEntries(entries: SpoolEntry[]): Promise<HandleResult> {
  if (!attachmentCfg || !attachNames) {
    const schema = await schemaForWrite();
    if (schema === "pause") return { ok: false, failed: entries, pause: true };
    let prepared = entries.map(entry => ({ entry, row: entry.row }));
    prepared = await filterExistingRequests(inlineNames.source, prepared);
    if (!prepared.length) return { ok: true, failed: [] };
    try {
      for (const chunk of chunkRows(prepared.map(p => p.row))) await insertRows(inlineNames.source, chunk);
    } catch (e) {
      console.error("clickhouse insert failed; keeping pending rows");
      return { ok: false, failed: prepared.map(p => p.entry) };
    }
    for (const p of prepared) spool.ack(p.entry);
    return { ok: true, failed: [] };
  }

  let schema = await schemaForWrite();
  if (schema === "pause") return { ok: false, failed: entries, pause: true };
  const attachments = new Map<string, { session_id: string; hash: string; length: number; data: string }>();
  const prepared: Prepared[] = [];
  for (const entry of entries) {
    const original = entry.row;
    const session = String(original.session_id ?? "");
    const enc = encodeAttachmentBody(String(original.req_body ?? ""), {
      sessionId: session,
      truncated: Number(original.truncated ?? 0) !== 0,
      minBytes: attachmentCfg.minBytes,
      maxAttachments: attachmentCfg.maxAttachments,
      maxMarkers: attachmentCfg.maxMarkers,
    });
    if (enc.dedup) {
      for (const a of enc.attachments) {
        const key = attachmentStorageKey(session, a.hash, a.length);
        const existing = attachments.get(key);
        if (existing && existing.data !== a.data) throw new Error("attachment hash collision");
        if (!existing) attachments.set(key, { session_id: session, hash: a.hash, length: a.length, data: a.data });
      }
      prepared.push({ entry, original, row: { ...original, req_body: enc.encoded, [DEDUP_COLUMN]: 1 }, dedup: true });
    } else {
      prepared.push({ entry, original, row: { ...original, [DEDUP_COLUMN]: 0 }, dedup: false });
    }
  }
  if (attachments.size) {
    let attachmentsOk = true;
    try {
      const valid = await lookupValidAttachments(attachNames.attachments, attachments);
      const missing = [...attachments.entries()].filter(([key]) => !valid.has(key)).map(([, row]) => row);
      for (const chunk of chunkRows(missing as unknown as Row[])) await insertRows(attachNames.attachments, chunk);
      if (missing.length) {
        await queryText(`SYSTEM RELOAD DICTIONARY ${attachNames.dict}`, 5000);
      }
      // A previous reload may have failed after the attachment INSERT succeeded.
      // Checking the table alone does not establish that the view can resolve it.
      const readable = await lookupValidAttachments(attachNames.attachments, attachments, attachNames.dict);
      if (readable.size !== attachments.size) throw new Error("unresolved attachment");
    } catch (e) {
      console.error("clickhouse attachment write failed, storing bodies inline");
      attachmentsOk = false;
    }
    if (!attachmentsOk) {
      for (let i = 0; i < prepared.length; i++) {
        if (prepared[i].dedup) prepared[i] = { ...prepared[i], row: { ...prepared[i].original, [DEDUP_COLUMN]: 0 }, dedup: false };
      }
    }
  }
  schema = await schemaForWrite();
  if (schema === "pause") return { ok: false, failed: entries, pause: true };
  let pending = prepared.map(p => ({ entry: p.entry, row: p.row }));
  pending = await filterExistingRequests(attachNames.requests, pending);
  if (!pending.length) return { ok: true, failed: [] };
  try {
    for (const chunk of chunkRows(pending.map(p => p.row))) await insertRows(attachNames.requests, chunk);
  } catch (e) {
    console.error("clickhouse insert failed; keeping pending rows");
    return { ok: false, failed: pending.map(p => p.entry) };
  }
  for (const p of pending) spool.ack(p.entry);
  return { ok: true, failed: [] };
}

let activeFlush: Promise<boolean> | null = null;
function flush(): Promise<boolean> {
  if (activeFlush) return activeFlush;
  activeFlush = (async () => {
    spool.recover();
    if (!queue.length) return !spool.failed;
    if (spool.failed) queue.sort((a, b) => Number(!!b.raw) - Number(!!a.raw));
    let size = 0, count = 0;
    for (const entry of queue) {
      if (spool.failed && count && !entry.raw) break;
      if (count >= 128 || (count && size + entry.bytes > 8 * 1024 * 1024)) break;
      size += entry.bytes;
      count++;
    }
    const batch = queue.splice(0, count);
    let result: HandleResult;
    try {
      result = await handleEntries(batch);
    } catch (e) {
      console.error("clickhouse flush failed; keeping pending rows");
      result = { ok: false, failed: batch };
    }
    if (result.ok) return true;
    for (const entry of result.failed) entry.needsCheck = true;
    queue.unshift(...result.failed.filter(entry => !entry.committed && spool.entries.includes(entry)));
    return false;
  })().finally(() => { activeFlush = null; });
  return activeFlush;
}
setInterval(() => { void flush(); }, FLUSH_INTERVAL_MS).unref();

type Capture = { budget: number; release: () => void; force: () => void };
const captures = new Map<string, Capture>();
const serializedBytes = (row: Row) => Buffer.byteLength(JSON.stringify(row));

// The body ceiling is chosen before forwarding and never reduced to free
// queue capacity. Only exceptional diagnostic metadata can exceed its reserve.
function capturedRow(row: Row, budget: number): Row {
  const response = String(row.res_body);
  if (Buffer.byteLength(response) > RESPONSE_CAP) {
    row.res_body = Buffer.from(response).subarray(0, RESPONSE_CAP).toString("utf8");
    row.truncated = 1;
  }
  if (serializedBytes(row) > budget) {
    Object.assign(row, { res_headers: "{}", upstream: "", error: "capture metadata limit", truncated: 1 });
  }
  return row;
}

function enqueueRow(row: Row): void {
  const id = String(row.id);
  const capture = captures.get(id);
  if (!capture) return; // already finalized by a forced shutdown
  const entry = spool.write(capturedRow(row, capture.budget));
  captures.delete(id);
  capture.release();
  queue.push(entry);
  if (spool.failed) {
    console.error("spool unavailable; pausing admission and attempting direct delivery");
    void flush();
  }
}

const cap = (b: Buffer): [string, number] => b.length > BODY_CAP ? [b.subarray(0, BODY_CAP).toString("utf8"), 1] : [b.toString("utf8"), 0];
const jsonOrUndefined = (b: Buffer): any => { try { return JSON.parse(b.toString("utf8")); } catch { return undefined; } };

async function readBody(req: http.IncomingMessage, limit: number): Promise<Buffer | null> {
  const chunks: Buffer[] = [];
  let bytes = 0;
  for await (const c of req.iterator({ destroyOnReturn: false })) {
    bytes += c.length;
    if (bytes > limit) { req.resume(); return null; }
    chunks.push(c as Buffer);
  }
  return Buffer.concat(chunks);
}

function authorized(req: http.IncomingMessage): boolean {
  const h = req.headers;
  const given = typeof h["x-api-key"] === "string" ? h["x-api-key"] : String(h.authorization ?? "").replace(/^Bearer\s+/i, "");
  const a = Buffer.from(given);
  return a.length === clientKey.length && timingSafeEqual(a, clientKey);
}

function send(res: http.ServerResponse, status: number, body: unknown): string {
  const text = JSON.stringify(body);
  res.writeHead(status, { "content-type": "application/json" }).end(text);
  return text;
}

let rr = 0;
async function decisions(req: http.IncomingMessage, res: http.ServerResponse, base: Row, reqBody: Buffer) {
  const start = Date.now();
  const done = (status: number, body: unknown, upstreamName = "", error = "") => {
    const text = send(res, status, body);
    enqueueRow({ ...base, status, duration_ms: Date.now() - start, upstream: upstreamName, error, res_body: text, res_headers: "{}" });
  };
  if (!authorized(req)) return done(401, { error: "invalid key" });
  const body = jsonOrUndefined(reqBody);
  if (!body || typeof body !== "object") return done(400, { error: "invalid JSON" });
  let dec;
  try { dec = parseDecision(body); } catch (e) { return done(422, { error: (e as Error).message }); }
  const alias = String(body.model ?? cfg.decisions.alias);
  const errors: string[] = [];
  const first = rr++;
  for (let i = 0; i < routes.length; i++) {
    const r = routes[(first + i) % routes.length];
    if (!canTranslate(dec, r.protocol)) continue;
    try {
      const out = toProviderDecision(dec, r.model, r.protocol);
      if (r.omitModel) delete out.model;
      const up = await fetch(r.url, {
        method: "POST",
        headers: { authorization: `Bearer ${r.key}`, "content-type": "application/json" },
        body: JSON.stringify(out),
        signal: AbortSignal.timeout(30_000),
      });
      if (!up.ok) throw new Error(`HTTP ${up.status} ${(await up.text()).slice(0, 200)}`);
      return done(200, normalizeDecisions(await up.json(), dec, alias), r.name);
    } catch (e) {
      errors.push(`${r.name}: ${(e as Error).message}`);
    }
  }
  done(502, { error: "all decision routes failed", details: errors }, "", errors.join(" | "));
}

type Forward = { path: string; headers: http.OutgoingHttpHeaders; filterList: boolean };

/** Send the request on with CLIProxyAPI's key; the client's own key never leaves PAG. */
function forwardFor(req: http.IncomingMessage, path: string, query: URLSearchParams): Forward {
  const headers: http.OutgoingHttpHeaders = { ...req.headers, authorization: `Bearer ${clientKey.toString()}` };
  delete headers["x-api-key"]; delete headers["x-goog-api-key"];
  const q = new URLSearchParams(query); q.delete("key");
  const qs = q.toString();
  return { path: path + (qs ? "?" + qs : ""), headers, filterList: req.method === "GET" && (path === "/v1/models" || path === "/v1beta/models") };
}

function apiError(res: http.ServerResponse, status: number, message: string): string {
  const type = status === 403 ? "permission_error" : status === 401 ? "authentication_error" : status === 503 ? "overloaded_error" : "invalid_request_error";
  return send(res, status, { type: "error", error: { type, code: status, message } });
}

async function proxy(req: http.IncomingMessage, res: http.ServerResponse, base: Row, reqBody: Buffer, log: boolean, fwd?: Forward) {
  const start = Date.now();
  let ttft = 0, finished = false;
  let responseStatus = 0, responsesStream = false, responseHeaders = "{}";
  const out: Buffer[] = [];
  let outSize = 0;
  const finish = (status: number, resHeaders: string, error = "") => {
    if (finished) return;
    finished = true;
    if (!log) return;
    const [res_body, t2] = cap(Buffer.concat(out));
    enqueueRow({ ...base, status, duration_ms: Date.now() - start, ttft_ms: ttft, error, res_headers: resHeaders, res_body, truncated: (base.truncated as number) | t2 | (outSize > RESPONSE_CAP ? 1 : 0) });
  };
  const headers: http.OutgoingHttpHeaders = fwd ? { ...fwd.headers } : { ...req.headers };
  delete headers.host;
  delete headers["accept-encoding"]; // keep upstream bodies readable in the log
  headers["content-length"] = String(reqBody.length);
  delete headers["transfer-encoding"];
  const up = http.request({ host: upstream.hostname, port: upstream.port, method: req.method, path: fwd?.path ?? req.url, headers }, ures => {
    responseStatus = ures.statusCode ?? 502;
    responseHeaders = redactHeaders(ures.headers);
    responsesStream = (req.url ?? "").split("?")[0] === "/v1/responses" && String(ures.headers["content-type"] ?? "").toLowerCase().includes("text/event-stream");
    const h = { ...ures.headers };
    delete h.connection; delete h["keep-alive"];
    if (fwd?.filterList && ures.statusCode === 200 && String(h["content-type"] ?? "").includes("json")) {
      const parts: Buffer[] = [];
      ures.on("data", (c: Buffer) => parts.push(c));
      ures.on("end", () => {
        let text = Buffer.concat(parts).toString("utf8");
        try { text = JSON.stringify(filterModelList(JSON.parse(text), settings, cfg.providers)); } catch { /* pass through as-is */ }
        delete h["content-length"]; delete h["transfer-encoding"];
        res.writeHead(200, h).end(text);
        ttft = Date.now() - start; out.push(Buffer.from(text));
        finish(200, redactHeaders(ures.headers));
      });
      ures.on("error", e => { res.destroy(); finish(502, "{}", e.message); });
      return;
    }
    res.writeHead(ures.statusCode ?? 502, h);
    ures.on("data", (c: Buffer) => {
      if (!ttft) ttft = Date.now() - start;
      if (outSize < RESPONSE_CAP) out.push(c.subarray(0, RESPONSE_CAP - outSize));
      outSize += c.length;
    });
    ures.on("end", () => finish(ures.statusCode ?? 502, redactHeaders(ures.headers)));
    ures.on("error", e => finish(502, "{}", e.message));
    ures.pipe(res);
  });
  up.on("error", e => {
    if (!res.headersSent) send(res, 502, { error: "upstream unreachable: " + e.message }); else res.destroy();
    finish(502, "{}", e.message);
  });
  res.on("close", () => {
    if (finished) return;
    // Codex may close the HTTP stream as soon as it receives the completed SSE event.
    const complete = responsesStream && responseStatus >= 200 && responseStatus < 300 && hasCompletedResponse(Buffer.concat(out).subarray(0, BODY_CAP));
    up.destroy();
    finish(complete ? responseStatus : 499, "{}", complete ? "" : "client closed");
  });
  if (log) captures.get(String(base.id))!.force = () => {
    const complete = responsesStream && responseStatus >= 200 && responseStatus < 300 &&
      hasCompletedResponse(Buffer.concat(out).subarray(0, BODY_CAP));
    if (!complete) base.truncated = 1;
    finish(responseStatus || 499, responseHeaders, complete ? "" : "shutdown during response");
    up.destroy();
    res.destroy();
  };
  up.end(reqBody);
}

function hasCompletedResponse(body: Buffer): boolean {
  const frames = body.toString("utf8").split(/\r?\n\r?\n/);
  frames.pop(); // The final event has no terminating blank line.
  return frames.some(frame => {
    const data = frame.split(/\r?\n/).filter(line => line.startsWith("data:")).map(line => line.slice(5).trimStart()).join("\n");
    if (!data) return false;
    try { return JSON.parse(data)?.type === "response.completed"; } catch { return false; }
  });
}

let shuttingDown = false;
let reservedBytes = 0;
let reservedEntries = 0;
function spoolHasRoom(estimate: number): boolean {
  return spool.bytes + reservedBytes + estimate <= spool.maxBytes && spool.count + reservedEntries + 1 <= spool.maxEntries;
}
async function acquireSpoolLease(estimate: number): Promise<(() => void) | null> {
  const deadline = Date.now() + BACKPRESSURE_TIMEOUT_MS;
  for (;;) {
    if (shuttingDown || spool.failed) return null;
    if (spoolHasRoom(estimate)) {
      reservedBytes += estimate;
      reservedEntries++;
      let released = false;
      return () => {
        if (released) return;
        released = true;
        reservedBytes = Math.max(0, reservedBytes - estimate);
        reservedEntries = Math.max(0, reservedEntries - 1);
      };
    }
    const left = deadline - Date.now();
    if (left <= 0) return null;
    await new Promise(r => setTimeout(r, Math.min(25, left)));
  }
}

const server = http.createServer(async (req, res) => {
  const path = (req.url ?? "/").split("?")[0];
  if (path === "/healthz") {
    if (spool.failed || spool.maxBytes <= RESPONSE_RESERVE) return void res.writeHead(503).end("storage unavailable");
    return void res.end("ok");
  }
  if (shuttingDown) return void apiError(res, 503, "server is shutting down");
  try {
    if (await handleAdmin(req, res, path, adminCtx)) return;
  } catch (e) {
    console.error("admin error:", (e as Error).message);
    if (!res.headersSent) send(res, 500, { error: "internal error" });
    return;
  }
  const post = req.method === "POST";

  let releaseLease: (() => void) | null = null;
  let budget = 0;
  if (post) {
    // At most six JSON bytes per captured byte (control escapes). A chunked
    // request has no trusted length and must reserve the full request allowance.
    const length = Number(req.headers["content-length"] ?? BODY_CAP);
    const requestLimit = Math.min(length, BODY_CAP);
    budget = Math.min(spool.maxBytes, 6 * requestLimit + RESPONSE_RESERVE + 128 * 1024);
    if (budget <= RESPONSE_RESERVE || (length > budget && req.headers["content-length"])) {
      return void apiError(res, 503, "logging capacity too small");
    }
    releaseLease = await acquireSpoolLease(budget);
    if (!releaseLease) return void apiError(res, 503, "logging queue unavailable; retry later");
  }
  let reqBody: Buffer;
  try {
    const body = await readBody(req, post && durable ? budget : Infinity);
    if (!body) {
      releaseLease?.();
      return void apiError(res, 503, "logging capacity too small");
    }
    reqBody = body;
  } catch { releaseLease?.(); return void res.destroy(); }
  if (res.destroyed) { releaseLease?.(); return; }
  const parsed = post ? jsonOrUndefined(reqBody) : undefined;
  const [req_body, truncated] = cap(reqBody);
  const base: Row = {
    ts: new Date().toISOString(), id: randomUUID(), kind: path === "/v1/decisions" ? "decisions" : "proxy",
    method: req.method ?? "", path, status: 0, duration_ms: 0, ttft_ms: 0,
    client_ip: req.socket.remoteAddress ?? "", user_agent: String(req.headers["user-agent"] ?? ""),
    session_id: sessionId(req.headers, parsed), model: String(parsed?.model ?? ""), stream: parsed?.stream === true ? 1 : 0,
    upstream: "", error: "", truncated, req_headers: redactHeaders(req.headers), req_body, res_headers: "{}", res_body: "",
  };
  const admit = () => {
    if (!post) return true;
    if (spool.failed || serializedBytes(base) + RESPONSE_RESERVE > budget) {
      releaseLease!();
      apiError(res, 503, "logging capacity too small");
      return false;
    }
    captures.set(String(base.id), {
      budget, release: releaseLease!,
      force: () => enqueueRow({ ...base, status: 499, truncated: 1, error: "shutdown during request" }),
    });
    return true;
  };
  if (post && path === "/v1/decisions") {
    if (admit()) return decisions(req, res, base, reqBody);
    return;
  }
  const query = new URLSearchParams((req.url ?? "").split("?")[1] ?? "");
  const key = resolveKey(givenKey(req.headers, query), clientKeys);
  // Unknown or missing key: forward untouched, CLIProxyAPI answers as before (401, management panel).
  if (!key) { if (admit()) return proxy(req, res, base, reqBody, post); return; }
  const p = plan({ method: req.method ?? "", path, body: parsed, scope: key.scope, settings, prefixes: cfg.providers });
  base.model = p.model;
  base.req_headers = JSON.stringify({ ...JSON.parse(base.req_headers as string), "x-pag-key": key.name });
  if (p.ok) base.upstream = p.provider;
  if (!admit()) return;
  if (!p.ok) {
    const text = apiError(res, p.status, p.error);
    if (post) enqueueRow({ ...base, status: p.status, error: p.error, res_body: text });
    return;
  }
  const fwd = forwardFor(req, p.path, query);
  return proxy(req, res, base, p.body ? Buffer.from(JSON.stringify(p.body)) : reqBody, post, fwd);
});
server.requestTimeout = 0;
server.timeout = 0;

function sleep(ms: number): Promise<void> { return new Promise(r => setTimeout(r, ms)); }

function closeHttpServer(): Promise<void> {
  return new Promise(resolve => {
    if (!server.listening) return resolve();
    let done = false;
    const finish = () => { if (done) return; done = true; clearInterval(iv); resolve(); };
    server.close(() => finish());
    server.closeIdleConnections?.();
    const iv = setInterval(() => server.closeIdleConnections?.(), 25);
    iv.unref();
  });
}

async function shutdown(signal: string): Promise<void> {
  if (shuttingDown) {
    for (const capture of captures.values()) capture.force();
    console.error(`${signal}: second signal, exiting without waiting`);
    process.exit(1);
  }
  shuttingDown = true;
  const deadline = Date.now() + SHUTDOWN_TIMEOUT_MS;
  let closed = false;
  const closedPromise = closeHttpServer().then(async () => {
    while (reservedEntries) await sleep(10);
    closed = true;
  });
  const drainBudget = Math.min(1000, Math.ceil(SHUTDOWN_TIMEOUT_MS / 4));
  await Promise.race([closedPromise, sleep(Math.max(0, deadline - Date.now() - drainBudget))]);
  const forced = !closed;
  if (forced) {
    for (const capture of captures.values()) capture.force();
    server.closeAllConnections();
    console.error(`${signal}: forced connection closure after saving active captures`);
  }
  while ((spool.count > 0 || activeFlush) && Date.now() < deadline) {
    const waitMs = Math.min(100, Math.max(1, deadline - Date.now()));
    const ok = await Promise.race([flush().catch(() => false), sleep(waitMs)]);
    if (ok === false) await sleep(waitMs);
  }
  if (!forced && closed && spool.count === 0 && queue.length === 0 && !activeFlush) {
    console.log(`${signal}: shutdown complete`);
    process.exit(0);
  }
  console.error(`${signal}: incomplete shutdown; pending=${spool.count} volatile=${spool.entries.filter(e => e.raw && !e.committed).length}`);
  process.exit(1);
}
for (const sig of ["SIGTERM", "SIGINT"]) process.on(sig, () => { void shutdown(sig); });

await assertSchemaAtStartup();
if (durable) {
  const target = attachNames?.requests ?? inlineNames.source;
  await queryText(`SELECT DISTINCT toString(id) AS id FROM ${target} LIMIT 0 FORMAT TabSeparated`, 5000);
}
server.listen(cfg.listen.port, cfg.listen.host, () => {
  const a = server.address();
  console.log(`pag-front on ${cfg.listen.host}:${typeof a === "object" && a ? a.port : cfg.listen.port} -> ${cfg.upstream}`);
});
