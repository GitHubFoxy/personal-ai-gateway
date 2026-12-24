import http from "node:http";
import https from "node:https";
import { randomUUID } from "node:crypto";
import { encodeAttachmentBody, type EncodeOptions } from "./attachments.ts";
import {
  checkedEndpoint, clickHouseError, CONTROL_NAME, DEDUP_COLUMN, REQUEST_COLUMNS, baseOf, createAttachmentsTableSql, createControlTableSql,
  createDictionarySql, createRequestsDataTableSql, createRestoredViewSql, createStateTableSql, dbOf,
  storageNames, type AttachmentSettings, type StorageNames,
} from "./storage.ts";

export type ClickHouseConfig = { url: string; user: string; password: string; timeoutMs?: number };

function parseTsvField(buf: Buffer): string {
  if (!buf.includes(92)) return buf.toString("latin1");
  const out = Buffer.allocUnsafe(buf.length);
  let j = 0;
  for (let i = 0; i < buf.length; i++) {
    let b = buf[i];
    if (b === 92 && i + 1 < buf.length) {
      i++;
      const n = buf[i];
      if (n === 98) b = 8;
      else if (n === 102) b = 12;
      else if (n === 110) b = 10;
      else if (n === 114) b = 13;
      else if (n === 116) b = 9;
      else if (n === 48) b = 0;
      else b = n;
    }
    out[j++] = b;
  }
  return out.subarray(0, j).toString("latin1");
}

function parseTsvLine(line: Buffer): string[] {
  const fields: string[] = [];
  let start = 0;
  for (;;) {
    const idx = line.indexOf(9, start);
    if (idx < 0) { fields.push(parseTsvField(line.subarray(start))); break; }
    fields.push(parseTsvField(line.subarray(start, idx)));
    start = idx + 1;
  }
  return fields;
}

function escapeTsvField(buf: Buffer): Buffer {
  let extra = 0;
  for (let i = 0; i < buf.length; i++) {
    const b = buf[i];
    if (b === 92 || b === 9 || b === 10 || b === 13 || b === 0) extra++;
  }
  if (!extra) return buf;
  const out = Buffer.allocUnsafe(buf.length + extra);
  let j = 0;
  for (let i = 0; i < buf.length; i++) {
    const b = buf[i];
    if (b === 92) { out[j++] = 92; out[j++] = 92; }
    else if (b === 9) { out[j++] = 92; out[j++] = 116; }
    else if (b === 10) { out[j++] = 92; out[j++] = 110; }
    else if (b === 13) { out[j++] = 92; out[j++] = 114; }
    else if (b === 0) { out[j++] = 92; out[j++] = 48; }
    else out[j++] = b;
  }
  return out;
}

export class ClickHouseClient {
  readonly cfg: ClickHouseConfig;
  constructor(cfg: ClickHouseConfig) {
    if (/[\r\n\0]/.test(cfg.password)) throw new Error("invalid ClickHouse credential file");
    const url = new URL(checkedEndpoint(cfg.url));
    url.searchParams.set("wait_end_of_query", "1");
    url.searchParams.set("async_insert", "0");
    // If a response is lost, a still-running statement blocks subsequent
    // queries (including lock release) on this same HTTP session.
    url.searchParams.set("session_id", randomUUID());
    this.cfg = { ...cfg, url: url.href };
  }
  headers(): Record<string, string> {
    return { "X-ClickHouse-User": this.cfg.user, "X-ClickHouse-Key": this.cfg.password };
  }
  timeout(ms?: number): AbortSignal { return AbortSignal.timeout(ms ?? this.cfg.timeoutMs ?? 300_000); }
  // Large scans can exceed fetch's independent five-minute header timeout.
  // This path accepts one aggregate only and never propagates server text.
  async aggregate(sql: string, timeoutMs: number): Promise<number> {
    const transport = this.cfg.url.startsWith("https:") ? https : http;
    return new Promise((resolve, reject) => {
      const fail = () => reject(new Error("ClickHouse verification interrupted"));
      const request = transport.request(this.cfg.url, {
        method: "POST", headers: this.headers(), signal: this.timeout(timeoutMs),
      }, response => {
        response.on("error", fail);
        if (response.statusCode !== 200) {
          const code = String(response.headers["x-clickhouse-exception-code"] ?? "");
          reject(new Error(`ClickHouse verification failed Code: ${/^\d+$/.test(code) ? code : "unknown"}`));
          response.resume();
          return;
        }
        let result = "";
        response.on("data", chunk => {
          result += chunk;
          if (result.length > 32) { fail(); response.destroy(); }
        });
        response.on("end", () => {
          if (!response.complete || !/^\d+\n$/.test(result) || !Number.isSafeInteger(Number(result))) return fail();
          resolve(Number(result));
        });
      });
      request.on("error", fail);
      request.end(sql);
    });
  }

  async query(sql: string, timeoutMs?: number): Promise<string> {
    const res = await fetch(this.cfg.url, { method: "POST", headers: this.headers(), body: sql, redirect: "error", signal: this.timeout(timeoutMs) });
    if (!res.ok) throw await clickHouseError(res);
    return await res.text();
  }
  async queryNoLog(sql: string, timeoutMs?: number): Promise<string> {
    const url = new URL(this.cfg.url);
    url.searchParams.set("log_queries", "0");
    const res = await fetch(url, { method: "POST", headers: this.headers(), body: sql, redirect: "error", signal: this.timeout(timeoutMs) });
    if (!res.ok) throw await clickHouseError(res);
    return await res.text();
  }
  async queryTSVAll(sql: string, timeoutMs?: number): Promise<string[][]> {
    const res = await fetch(this.cfg.url, { method: "POST", headers: this.headers(), body: sql, redirect: "error", signal: this.timeout(timeoutMs) });
    if (!res.ok) throw await clickHouseError(res);
    if (!res.body) return [];
    const reader = res.body.getReader();
    const rows: string[][] = [];
    let pending: Buffer[] = [];
    let pendingLen = 0;
    const emitLine = (line: Buffer) => {
      if (!line.length) return;
      rows.push(parseTsvLine(line));
    };
    const consume = (chunk: Buffer) => {
      let start = 0;
      for (;;) {
        const idx = chunk.indexOf(10, start);
        if (idx < 0) {
          if (start < chunk.length) {
            pending.push(Buffer.from(chunk.subarray(start)));
            pendingLen += chunk.length - start;
          }
          return;
        }
        const piece = chunk.subarray(start, idx);
        if (pendingLen === 0) emitLine(piece);
        else {
          pending.push(Buffer.from(piece));
          emitLine(Buffer.concat(pending, pendingLen + piece.length));
          pending = [];
          pendingLen = 0;
        }
        start = idx + 1;
      }
    };
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      consume(Buffer.from(value));
    }
    if (pendingLen) emitLine(Buffer.concat(pending, pendingLen));
    return rows;
  }
  async insertTSV(table: string, columns: readonly string[], rows: Record<string, unknown>[], timeoutMs?: number): Promise<void> {
    if (!rows.length) return;
    const tab = Buffer.from([9]);
    const nl = Buffer.from([10]);
    const chunks: Buffer[] = [];
    for (const row of rows) {
      for (let i = 0; i < columns.length; i++) {
        if (i) chunks.push(tab);
        const c = columns[i];
        const v = row[c];
        if (v === undefined || v === null) throw new Error(`missing TSV column ${c} for ${table}`);
        let b: Buffer;
        if (Buffer.isBuffer(v)) b = v;
        else if (typeof v === "number" || typeof v === "bigint" || typeof v === "boolean") b = Buffer.from(String(v), "ascii");
        else b = Buffer.from(String(v), "latin1");
        chunks.push(escapeTsvField(b));
      }
      chunks.push(nl);
    }
    const url = new URL(this.cfg.url);
    url.searchParams.set("query", `INSERT INTO ${table} (${columns.join(", ")}) FORMAT TabSeparated`);
    url.searchParams.set("date_time_input_format", "best_effort");
    const res = await fetch(url, { method: "POST", headers: this.headers(), body: Buffer.concat(chunks), redirect: "error", signal: this.timeout(timeoutMs) });
    if (!res.ok) throw await clickHouseError(res);
  }
  async insert(table: string, columns: readonly string[], rows: Record<string, unknown>[], timeoutMs?: number): Promise<void> {
    if (!rows.length) return;
    const url = new URL(this.cfg.url);
    url.searchParams.set("query", `INSERT INTO ${table} (${columns.join(", ")}) FORMAT JSONEachRow`);
    url.searchParams.set("date_time_input_format", "best_effort");
    const body = rows.map(r => JSON.stringify(r)).join("\n") + "\n";
    const res = await fetch(url, { method: "POST", headers: this.headers(), body, redirect: "error", signal: this.timeout(timeoutMs) });
    if (!res.ok) throw await clickHouseError(res);
  }
}

export type MigrationOptions = {
  ch: ClickHouseClient;
  settings?: AttachmentSettings;
  batchRows?: number;
  lookbackMs?: number;
  drainMs?: number;
  writersFenced?: boolean;
  visibilityWitness?: ClickHouseClient;
  insertChunkBytes?: number;
  log?: (line: string) => void;
};

export type MigrationState = { phase: string; last_ms: number; last_id: string; detail: string };

export type VerifyStats = {
  ok: boolean;
  left_rows: number;
  left_ids: number;
  right_rows: number;
  right_ids: number;
  missing_right: number;
  extra_right: number;
  mismatched: number;
};

export type ControlRow = {
  mode: string;
  generation: number;
  source_table: string;
  requests_table: string;
  attachments_table: string;
  view_table: string;
  dictionary_table: string;
  active_table: string;
};

const ZERO_ID = "00000000-0000-0000-0000-000000000000";
const STATE_NAME = "attachment_dedup";
const ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const NUL_SEP = String.fromCharCode(0);

function formatTs(ms: number): string {
  if (!Number.isSafeInteger(ms) || ms < 0) throw new Error("invalid timestamp in migration state");
  const d = new Date(ms);
  if (!Number.isFinite(d.getTime())) throw new Error("invalid timestamp in migration state");
  return d.toISOString().slice(0, 23).replace("T", " ");
}
function sleep(ms: number): Promise<void> { return new Promise(r => setTimeout(r, Math.max(0, ms))); }
function sqlStr(s: string): string {
  return "'" + s.replace(/\\/g, "\\\\").replace(/'/g, "\\'") + "'";
}
function hashExpr(col: string, alias = "t"): string {
  if (col === "ts") return `hex(SHA256(toString(toUnixTimestamp64Milli(${alias}.ts))))`;
  return `hex(SHA256(toString(${alias}.${col})))`;
}
function hashColumnsSql(alias = "t"): string {
  const cols = REQUEST_COLUMNS.map(c => hashExpr(c, alias)).join(", ");
  return `${alias}.id AS id, SHA256(concat(${cols})) AS digest`;
}
function attachmentStorageKey(session: string, hash: string, length: number): string {
  return `${session}${NUL_SEP}${hash}:${length}`;
}
export class Migrator {
  ch: ClickHouseClient;
  names: StorageNames;
  settings: AttachmentSettings;

  constructor(opts: MigrationOptions) {
    this.ch = opts.ch;
    this.settings = opts.settings ?? {};
    this.names = storageNames(this.settings);
    const names = Object.values(this.names);
    if (new Set(names).size !== names.length || names.some(n => dbOf(n) !== dbOf(this.names.source))) {
      throw new Error("storage objects must have distinct names in one database");
    }
  }

  private log(opts: MigrationOptions, line: string): void {
    opts.log?.(line);
  }

  async tableEngine(table: string): Promise<string> {
    const [db, name] = [dbOf(table), baseOf(table)];
    const out = await this.ch.query(`SELECT engine FROM system.tables WHERE database = ${sqlStr(db)} AND name = ${sqlStr(name)} FORMAT TabSeparated`);
    return out.trim();
  }

  async databaseEngine(db: string): Promise<string> {
    const out = await this.ch.query(`SELECT engine FROM system.databases WHERE name = ${sqlStr(db)} FORMAT TabSeparated`);
    return out.trim();
  }

  async getState(): Promise<MigrationState | null> {
    const rows = await this.ch.queryTSVAll(
      `SELECT phase, toUnixTimestamp64Milli(last_ts) AS last_ms, toString(last_id) AS last_id, detail FROM ${this.names.state} FINAL WHERE name = ${sqlStr(STATE_NAME)} ORDER BY updated_at DESC LIMIT 1 FORMAT TabSeparated`,
      300_000,
    );
    if (!rows.length) return null;
    const r = rows[0];
    const ms = Number(r[1]);
    if (!/^\d+$/.test(r[1]) || !Number.isSafeInteger(ms) || ms < 0) throw new Error("migration state has invalid last_ms");
    return { phase: String(r[0]), last_ms: ms, last_id: String(r[2] || ZERO_ID), detail: String(r[3] ?? "") };
  }

  async setState(phase: string, lastMs = 0, lastId = ZERO_ID, detail = ""): Promise<void> {
    const ms = Number(lastMs);
    if (!Number.isSafeInteger(ms) || ms < 0) throw new Error("invalid state timestamp");
    const id = String(lastId || ZERO_ID);
    if (!ID_RE.test(id)) throw new Error("invalid state id");
    await this.ch.insert(this.names.state, ["name", "phase", "last_ts", "last_id", "detail"], [{
      name: STATE_NAME, phase, last_ts: formatTs(ms), last_id: id, detail,
    }]);
  }

  async readControl(): Promise<ControlRow | null> {
    const rows = await this.ch.queryTSVAll(
      `SELECT mode, generation, source_table, requests_table, attachments_table, view_table, dictionary_table, active_table FROM ${this.names.control} FINAL WHERE name = ${sqlStr(CONTROL_NAME)} ORDER BY updated_at DESC LIMIT 1 FORMAT TabSeparated`,
      300_000,
    );
    if (!rows.length) return null;
    const r = rows[0];
    const generation = Number(r[1]);
    if (!Number.isSafeInteger(generation) || generation < 0) throw new Error("storage control has invalid generation");
    return {
      mode: String(r[0]), generation,
      source_table: String(r[2]), requests_table: String(r[3]),
      attachments_table: String(r[4]), view_table: String(r[5]),
      dictionary_table: String(r[6]), active_table: String(r[7]),
    };
  }

  async setControl(row: ControlRow): Promise<void> {
    if (!"inline dedup switching".split(" ").includes(row.mode)) throw new Error(`invalid storage mode ${row.mode}`);
    if (!Number.isSafeInteger(row.generation) || row.generation < 0) throw new Error("invalid generation");
    await this.ch.insert(this.names.control, ["name", "mode", "generation", "source_table", "requests_table", "attachments_table", "view_table", "dictionary_table", "active_table"], [{
      name: CONTROL_NAME, ...row,
    }]);
  }

  async ensureControl(initialize = false): Promise<ControlRow> {
    if (initialize) await this.ch.query(createControlTableSql(this.names.control));
    const existing = await this.readControl();
    if (existing) {
      if (existing.source_table !== this.names.source || existing.requests_table !== this.names.requests ||
          existing.attachments_table !== this.names.attachments || existing.dictionary_table !== this.names.dict ||
          existing.view_table !== this.names.view) throw new Error("storage control does not match configuration");
      return existing;
    }
    if (!initialize || await this.getState()) throw new Error("storage control is missing; cannot infer a safe generation");
    const row: ControlRow = {
      mode: "inline",
      generation: 0,
      source_table: this.names.source,
      requests_table: this.names.requests,
      attachments_table: this.names.attachments,
      view_table: this.names.view,
      dictionary_table: this.names.dict,
      active_table: this.names.source,
    };
    await this.setControl(row);
    return row;
  }

  private async acquireLock(): Promise<() => Promise<void>> {
    const lock = this.names.lock;
    try {
      await this.ch.query(`CREATE TABLE ${lock} (owner String, acquired_at DateTime64(3, 'UTC')) ENGINE=Memory`);
    } catch (e) {
      const msg = (e as Error).message;
      if (/already exists/i.test(msg)) throw new Error(`migration lock is held: ${lock}`);
      throw e;
    }
    try {
      await this.ch.insert(lock, ["owner", "acquired_at"], [{ owner: `${process.pid}-${randomUUID()}`, acquired_at: formatTs(Date.now()) }]);
    } catch (e) {
      try { await this.ch.query(`DROP TABLE IF EXISTS ${lock}`); } catch { /* best effort */ }
      throw e;
    }
    return async () => {
      await this.ch.query(`DROP TABLE IF EXISTS ${lock}`);
    };
  }

  async ensureView(view: string): Promise<void> {
    const engine = await this.tableEngine(view);
    if (engine && engine.toLowerCase() !== "view") throw new Error(`${view} exists and is not a view`);
    await this.ch.query(createRestoredViewSql(view, this.names.requests, this.names.attachments, this.names.dict, this.settings.viewSecurity));
  }

  async prepare(opts: MigrationOptions): Promise<void> {
    if ((await this.databaseEngine(dbOf(this.names.source))).toLowerCase() !== "atomic") {
      throw new Error("migration requires Atomic database for atomic EXCHANGE TABLES");
    }
    const release = await this.acquireLock();
    try {
      const srcEngine = await this.tableEngine(this.names.source);
      if (!srcEngine) throw new Error(`source table ${this.names.source} does not exist`);
      if (srcEngine !== "MergeTree") throw new Error("expected an inline MergeTree source");
      await this.ch.query(createAttachmentsTableSql(this.names.attachments));
      await this.ch.query(createRequestsDataTableSql(this.names.requests));
      await this.ch.query(createStateTableSql(this.names.state));
      if ((await this.ensureControl(true)).mode !== "inline") throw new Error("finish the interrupted migration before prepare");
      await this.ch.queryNoLog(createDictionarySql(this.names.dict, this.names.attachments, {
        collection: this.settings.dictionarySourceCollection ?? "", settings: this.settings,
      }));
      // Resolve an impossible key now, before a long backfill can hide an ACL error.
      await this.ch.query(`SELECT length(dictGetOrDefault('${this.names.dict}', 'data',
        ('', '', toUInt64(0)), '')) FORMAT TSV`, 30_000);
      await this.ensureView(this.names.view);
      if (!(await this.getState())) await this.setState("prepared");
      this.log(opts, `prepared ${this.names.source} -> ${this.names.requests} + ${this.names.attachments} (dict ${this.names.dict})`);
    } finally { await release(); }
  }

  private async insertChunked(table: string, columns: readonly string[], rows: Record<string, unknown>[], maxBytes: number): Promise<number> {
    let chunk: Record<string, unknown>[] = [];
    let bytes = 0;
    let sent = 0;
    const flush = async () => {
      if (!chunk.length) return;
      await this.ch.insertTSV(table, columns, chunk);
      sent += chunk.length;
      chunk = [];
      bytes = 0;
    };
    for (const row of rows) {
      const lineBytes = Object.values(row).reduce((a: number, v: unknown) => a + (typeof v === "string" ? Buffer.byteLength(v, "latin1") : 16), 0) + 8;
      if (chunk.length && bytes + lineBytes > maxBytes) await flush();
      chunk.push(row);
      bytes += lineBytes;
    }
    await flush();
    return sent;
  }

  private async reloadDictionary(): Promise<void> {
    await this.ch.query(`SYSTEM RELOAD DICTIONARY ${this.names.dict}`, 30_000);
  }

  private async lookupValidAttachments(rows: Map<string, Record<string, unknown>>): Promise<Set<string>> {
    const valid = new Set<string>();
    if (!rows.size) return valid;
    const hashes = [...new Set([...rows.values()].map(r => String(r.hash)))];
    if (hashes.length > 500) {
      const entries = [...rows];
      for (let i = 0; i < entries.length; i += 500) {
        for (const key of await this.lookupValidAttachments(new Map(entries.slice(i, i + 500)))) valid.add(key);
      }
      return valid;
    }
    const tsv = await this.ch.queryTSVAll(
      `SELECT session_id, hash, length, length(data) AS dlen, lower(hex(SHA256(data))) AS chash FROM ${this.names.attachments} FINAL WHERE hash IN (${hashes.map(sqlStr).join(",")}) FORMAT TabSeparated`,
      300_000,
    );
    for (const r of tsv) {
      const key = attachmentStorageKey(String(r[0]), String(r[1]), Number(r[2]));
      if (!rows.has(key)) continue;
      if (Number(r[3]) === Number(r[2]) && String(r[4]).toLowerCase() === String(r[1]).toLowerCase()) valid.add(key);
    }
    return valid;
  }

  private async writeEncodedRows(sourceRows: Record<string, unknown>[], opts: MigrationOptions): Promise<{ rows: number; attachments: number; deduped: number }> {
    const chunkBytes = opts.insertChunkBytes ?? 4 * 1024 * 1024;
    const encOpts: EncodeOptions = {
      minBytes: this.settings.minBytes,
      maxAttachments: this.settings.maxAttachments,
      maxMarkers: this.settings.maxMarkers,
    };
    const attachCols = ["session_id", "hash", "length", "data"] as const;
    const reqCols = [...REQUEST_COLUMNS, DEDUP_COLUMN] as const;
    const attachments = new Map<string, Record<string, unknown>>();
    const reqRows: Record<string, unknown>[] = [];
    let deduped = 0;
    for (const src of sourceRows) {
      const row: Record<string, unknown> = { ...src };
      delete row.__ms;
      const session = String(row.session_id ?? "");
      const enc = encodeAttachmentBody(String(row.req_body ?? ""), {
        ...encOpts, sessionId: session, truncated: Number(row.truncated ?? 0) !== 0,
      });
      for (const a of enc.attachments) {
        const key = attachmentStorageKey(session, a.hash, a.length);
        const existing = attachments.get(key);
        if (!existing) attachments.set(key, { session_id: session, hash: a.hash, length: a.length, data: a.data });
        else if (existing.data !== a.data) throw new Error("attachment hash collision");
      }
      row.req_body = enc.encoded;
      row[DEDUP_COLUMN] = enc.dedup ? 1 : 0;
      if (enc.dedup) deduped++;
      reqRows.push(row);
    }
    const valid = await this.lookupValidAttachments(attachments);
    const missing = [...attachments.entries()].filter(([key]) => !valid.has(key)).map(([, row]) => row);
    await this.insertChunked(this.names.attachments, attachCols, missing, chunkBytes);
    if (missing.length) await this.reloadDictionary();
    await this.insertChunked(this.names.requests, reqCols, reqRows, chunkBytes);
    return { rows: reqRows.length, attachments: missing.length, deduped };
  }

  private async missingKeysById(sourceTable: string, targetTable: string, limit: number): Promise<{ ms: number; id: string }[]> {
    const out = await this.ch.query(`SELECT toUnixTimestamp64Milli(s.ts) AS ms, toString(s.id) AS id
FROM ${sourceTable} AS s LEFT ANTI JOIN ${targetTable} AS t ON s.id = t.id
ORDER BY s.ts, s.id LIMIT ${limit} FORMAT TabSeparated`, 300_000);
    return out.split("\n").filter(Boolean).map(line => {
      const [msS, id] = line.split("\t");
      const ms = Number(msS);
      if (!Number.isFinite(ms) || !ID_RE.test(id)) throw new Error("unexpected reconcile key");
      return { ms, id };
    });
  }

  private async fetchRowsByKeys(table: string, keys: { ms: number; id: string }[]): Promise<Record<string, unknown>[]> {
    const cols = REQUEST_COLUMNS.map(c => `t.${c}`).join(", ");
    const tuples = keys.map(k => `(fromUnixTimestamp64Milli(${k.ms}, 'UTC'), toUUID('${k.id}'))`).join(", ");
    const raw = await this.ch.queryTSVAll(
      `SELECT ${cols} FROM ${table} AS t WHERE (t.ts, t.id) IN (${tuples}) ORDER BY t.ts, t.id LIMIT ${keys.length + 1} SETTINGS max_execution_time=180, max_threads=1, max_block_size=2, max_memory_usage=1200000000 FORMAT TabSeparated`,
      600_000,
    );
    return raw.map(fields => {
      if (fields.length !== REQUEST_COLUMNS.length) throw new Error("unexpected TSV field count");
      const row: Record<string, unknown> = {};
      REQUEST_COLUMNS.forEach((col, i) => { row[col] = fields[i]; });
      return row;
    });
  }

  async reconcileMissing(sourceTable: string, targetTable: string, opts: MigrationOptions): Promise<number> {
    const limitRows = Math.min(opts.batchRows ?? 4, 4);
    let total = 0;
    for (;;) {
      const keys = await this.missingKeysById(sourceTable, targetTable, limitRows);
      if (!keys.length) break;
      const rows = await this.fetchRowsByKeys(sourceTable, keys);
      if (rows.length !== keys.length) throw new Error(`reconcile fetch mismatch: wanted ${keys.length}, got ${rows.length}`);
      const r = await this.writeEncodedRows(rows, opts);
      total += r.rows;
      if (total % (limitRows * 20) === 0) this.log(opts, `reconciled ${total} missing rows from ${sourceTable}`);
    }
    if (total) this.log(opts, `reconciled ${total} missing rows from ${sourceTable}`);
    return total;
  }

  private sourceQuery(cursorMs: number, cursorId: string, batchRows: number): string {
    const cols = REQUEST_COLUMNS.map(c => `${c}`).join(", ");
    const settings = [
      "max_execution_time=60",
      `max_result_rows=${batchRows + 1}`,
      "max_result_bytes=134217728",
      "result_overflow_mode='throw'",
      "max_threads=1",
      "max_block_size=2",
      "max_memory_usage=800000000",
    ].join(", ");
    return `SELECT toUnixTimestamp64Milli(ts) AS __ms, ${cols} FROM ${this.names.source}
WHERE (ts, id) > (fromUnixTimestamp64Milli(${cursorMs}, 'UTC'), toUUID('${cursorId}'))
ORDER BY ts, id LIMIT ${batchRows} SETTINGS ${settings} FORMAT TabSeparated`;
  }

  async backfill(opts: MigrationOptions): Promise<{ rows: number; attachments: number; deduped: number }> {
    const release = await this.acquireLock();
    try {
      const state = await this.getState();
      if (!state) throw new Error("run prepare first");
      if ((await this.ensureControl()).mode !== "inline" || ["switching", "rolling_back", "switched"].includes(state.phase)) throw new Error("source is already switched; rollback before backfill");
      if ((await this.tableEngine(this.names.source)).toLowerCase() === "view") throw new Error("source is a view; rollback before backfill");
      let limitRows = opts.batchRows ?? 8;
      const lookback = opts.lookbackMs ?? 60_000;
      let highMs = state.last_ms || 0;
      let highId = state.last_id || ZERO_ID;
      let cursorMs = highMs;
      let cursorId = highId;
      if (highMs > 0 && lookback > 0) { cursorMs = Math.max(0, highMs - lookback); cursorId = ZERO_ID; }
      let rowsDone = 0, attachmentsDone = 0, dedupedDone = 0;
      for (;;) {
        const sql = this.sourceQuery(cursorMs, cursorId, limitRows);
        let rawBatch: string[][];
        try {
          rawBatch = await this.ch.queryTSVAll(sql, 300_000);
        } catch (e) {
          if (limitRows <= 1 || !/Code: (396|241|307|158|159)\b/.test((e as Error).message)) throw e;
          limitRows = Math.ceil(limitRows / 2);
          continue;
        }
        if (!rawBatch.length) break;
        const batch = rawBatch.map(fields => {
          if (fields.length !== REQUEST_COLUMNS.length + 1) throw new Error("unexpected source TSV field count");
          const row: Record<string, unknown> = { __ms: fields[0] };
          REQUEST_COLUMNS.forEach((col, i) => { row[col] = fields[i + 1]; });
          return row;
        });
        const res = await this.writeEncodedRows(batch, opts);
        rowsDone += res.rows; attachmentsDone += res.attachments; dedupedDone += res.deduped;
        const last = batch[batch.length - 1];
        cursorMs = Number(last.__ms);
        cursorId = String(last.id);
        if (!Number.isFinite(cursorMs) || !ID_RE.test(cursorId)) throw new Error("unexpected source key");
        if (cursorMs > highMs || (cursorMs === highMs && cursorId > highId)) { highMs = cursorMs; highId = cursorId; }
        await this.setState("backfilling", highMs, highId);
        // Avoid keeping tiny pages for the rest of the migration after a
        // cluster of large bodies forced the requested page size down.
        if (limitRows < (opts.batchRows ?? 8) &&
            batch.reduce((n, r) => n + String(r.req_body).length + String(r.res_body).length, 0) < 24 * 1024 * 1024) {
          limitRows = Math.min(opts.batchRows ?? 8, limitRows * 2);
        }
        if (rowsDone % (limitRows * 20) === 0) this.log(opts, `backfilled ${rowsDone} rows, ${attachmentsDone} attachments, ${dedupedDone} bodies marked`);
      }
      const reconciled = await this.reconcileMissing(this.names.source, this.names.requests, opts);
      rowsDone += reconciled;
      if (state.phase !== "backfilling") await this.setState("backfilling", highMs, highId);
      this.log(opts, `backfill pass finished: ${rowsDone} rows, ${attachmentsDone} new attachment rows, ${dedupedDone} deduped bodies, ${reconciled} reconciled`);
      return { rows: rowsDone, attachments: attachmentsDone, deduped: dedupedDone };
    } finally { await release(); }
  }

  async verifyTables(left: string, right: string, full = true): Promise<VerifyStats> {
    const countsSql = `SELECT
      (SELECT count() FROM ${left}) AS left_rows,
      (SELECT uniqExact(id) FROM ${left}) AS left_ids,
      (SELECT count() FROM ${right}) AS right_rows,
      (SELECT uniqExact(id) FROM ${right}) AS right_ids
      SETTINGS max_threads=1, max_block_size=8 FORMAT TabSeparated`;
    const counts = (await this.ch.queryTSVAll(countsSql))[0];
    const diffSql = `SELECT
      (SELECT count() FROM ${left} AS l LEFT ANTI JOIN ${right} AS r ON l.id = r.id) AS missing_right,
      (SELECT count() FROM ${right} AS r LEFT ANTI JOIN ${left} AS l ON r.id = l.id) AS extra_right
      SETTINGS max_threads=1, max_block_size=8 FORMAT TabSeparated`;
    const diff = (await this.ch.queryTSVAll(diffSql))[0];
    if (counts?.length !== 4 || diff?.length !== 2 ||
        ![...counts, ...diff].every(v => /^\d+$/.test(v) && Number.isSafeInteger(Number(v)))) {
      throw new Error("invalid verification counts");
    }
    const left_rows = Number(counts[0]), left_ids = Number(counts[1]);
    const right_rows = Number(counts[2]), right_ids = Number(counts[3]);
    const missing_right = Number(diff[0]), extra_right = Number(diff[1]);
    // Aggregate fixed-width digests, never materialize sorted bodies or ship them to the client.
    const hashes = hashColumnsSql();
    const mismatched = full ? await this.ch.aggregate(`SELECT count() FROM (
      SELECT id FROM (
        SELECT ${hashes} FROM ${left} AS t
        UNION ALL
        SELECT ${hashes} FROM ${right} AS t
      ) GROUP BY id HAVING count() != 2 OR min(digest) != max(digest)
    ) SETTINGS max_threads=1, max_block_size=4, max_memory_usage=900000000,
      max_bytes_before_external_group_by=128000000, max_execution_time=1200 FORMAT TSV`, 1_230_000) : 0;
    const ok = left_rows === right_rows && left_rows === left_ids && right_rows === right_ids &&
      missing_right === 0 && extra_right === 0 && mismatched === 0;
    return { ok, left_rows, left_ids, right_rows, right_ids, missing_right, extra_right, mismatched };
  }

  async verify(opts: MigrationOptions & { updateState?: boolean }): Promise<VerifyStats> {
    const release = await this.acquireLock();
    try {
      const state = await this.getState();
      if (!state) throw new Error("run prepare first");
      if ((await this.ensureControl()).mode !== "inline" || ["switching", "rolling_back", "switched"].includes(state.phase)) throw new Error("source is switched; rollback before verify");
      await this.ensureView(this.names.view);
      const fpBefore = await this.fingerprint(this.names.source);
      const stats = await this.verifyTables(this.names.source, this.names.view);
      const fpAfter = await this.fingerprint(this.names.source);
      const ok = stats.ok && fpBefore === fpAfter;
      const finalStats = { ...stats, ok };
      if (opts.updateState !== false) {
        await this.setState(ok ? "verified" : "backfilling", state.last_ms, state.last_id, JSON.stringify({ ...finalStats, fingerprint: fpAfter }));
      }
      this.log(opts, `verify ${ok ? "ok" : "FAILED"}: ${JSON.stringify(finalStats)}`);
      return finalStats;
    } finally { await release(); }
  }

  private async fingerprint(table: string): Promise<string> {
    const out = await this.ch.query(`SELECT hex(SHA256(toString(tuple(count(), max(ts), groupBitXor(cityHash64(ts,id)))))) FROM ${table} FORMAT TabSeparated`);
    return out.trim();
  }

  private parseDetail(state: MigrationState): Record<string, unknown> {
    try { const v = JSON.parse(state.detail || "{}"); return v && typeof v === "object" ? v as Record<string, unknown> : {}; }
    catch { return {}; }
  }

  private async requireAtomic(): Promise<void> {
    if ((await this.databaseEngine(dbOf(this.names.source))).toLowerCase() !== "atomic") {
      throw new Error("atomic EXCHANGE requires an Atomic database");
    }
  }

  // No database query can prevent a new, uncooperative writer from starting.
  // An operator fence is mandatory in addition to the generation check.
  async preflight(opts: MigrationOptions): Promise<void> {
    if (opts.writersFenced !== true) throw new Error("stop and fence external writers; --writers-fenced is required");
    const witness = opts.visibilityWitness;
    if (!witness || witness.cfg.user === this.ch.cfg.user) throw new Error("a distinct reader is required to verify process visibility");
    for (const table of ["processes", "asynchronous_inserts"]) {
      if ((await this.ch.query(`CHECK GRANT SELECT ON system.${table}`, 5000)).trim() !== "1") {
        throw new Error("insufficient migration process visibility");
      }
    }
    const token = "pag_probe_" + randomUUID().replaceAll("-", "");
    // A grant alone does not demonstrate cross-user visibility on every installation.
    let finished = false, visible = false;
    const probe = witness.query(`SELECT sleep(0.6) AS ${token}`, 5000)
      .then(() => true, () => false).finally(() => { finished = true; });
    while (!finished) {
      const n = await this.ch.query(`SELECT count() FROM system.processes
        WHERE user != currentUser() AND position(query, '${token}') > 0 FORMAT TSV`, 5000);
      if (n.trim() === "1") { visible = true; break; }
      await sleep(30);
    }
    if (!await probe || !visible) throw new Error("cannot verify cross-user process visibility");
    await this.drainWriters({ ...opts, drainMs: 0 });
  }

  private async drainWriters(opts: MigrationOptions): Promise<void> {
    const delay = opts.drainMs ?? 2000;
    if (delay > 0) await sleep(delay);
    // The generation check runs inside INSERT SELECT. Only queries already
    // registered when the control row changed could have observed the old mode.
    const deadline = Date.now() + 60_000;
    while (true) {
      const db = dbOf(this.names.source);
      const n = await this.ch.query(`SELECT
        (SELECT count() FROM system.processes
          WHERE startsWith(query_id, 'pag-write-${this.names.source}-')
             OR (query_kind IN ('Insert','AsyncInsertFlush')
                 AND (current_database = '${db}' OR positionCaseInsensitive(query, '${db}') > 0)))
        + (SELECT count() FROM system.asynchronous_inserts WHERE database = '${db}')
        FORMAT TSV`, 5000);
      if (n.trim() === "0") return;
      if (Date.now() >= deadline) throw new Error("active writers did not drain");
      await sleep(100);
    }
  }

  async switch(opts: MigrationOptions): Promise<{ backup: string; verify: VerifyStats; post: VerifyStats }> {
    await this.requireAtomic();
    await this.preflight(opts);
    const release = await this.acquireLock();
    try {
      const state = await this.getState();
      if (!state) throw new Error("run prepare and backfill first");
      const srcEngine = (await this.tableEngine(this.names.source)).toLowerCase();
      const viewEngine = (await this.tableEngine(this.names.view)).toLowerCase();
      const preLayout = srcEngine === "mergetree" && viewEngine === "view";
      const postLayout = srcEngine === "view" && viewEngine === "mergetree";
      if (!preLayout && !postLayout) throw new Error(`unexpected migration layout: source=${srcEngine || "missing"} view=${viewEngine || "missing"}`);
      let ctl = await this.ensureControl();
      const detail = this.parseDetail(state);

      if (preLayout) {
        if (ctl.mode !== "inline" && ctl.mode !== "switching") throw new Error("storage mode conflicts with switch layout");
        if (state.phase === "switched" || state.phase === "rolled_back") throw new Error(`cannot switch from state ${state.phase}`);
        if (state.phase === "verified" && detail.fingerprint !== await this.fingerprint(this.names.source)) {
          if (ctl.mode === "switching") await this.setControl({ ...ctl, mode: "inline" });
          throw new Error("source changed; verification required");
        }
        if (state.phase !== "verified" && state.phase !== "switching") {
          throw new Error("verification required before switch; stop writers, run backfill and verify");
        }
        if (ctl.mode !== "switching") {
          await this.setControl({ ...ctl, mode: "switching" });
        }
        await this.drainWriters(opts);
        try {
          await this.ensureView(this.names.view);
          const reconciled = await this.reconcileMissing(this.names.source, this.names.requests, opts);
          if (reconciled) this.log(opts, `switch reconciled ${reconciled} source rows`);
          const stats = await this.verifyTables(this.names.source, this.names.view);
          if (!stats.ok) throw new Error(`verification failed before switch: ${JSON.stringify(stats)}`);
          const nextGen = ctl.generation + 1;
          await this.setState("switching", state.last_ms, state.last_id, JSON.stringify({
            action: "switch", backup: this.names.view, source: this.names.source, base: this.names.requests,
            attachments: this.names.attachments, view: this.names.view, generation: nextGen, verify: stats,
          }));
          await this.drainWriters({ ...opts, drainMs: 0 });
          await this.ch.query(`EXCHANGE TABLES ${this.names.source} AND ${this.names.view}`);
          this.log(opts, `exchanged ${this.names.source} <-> ${this.names.view}`);
        } catch (e) {
          const fresh = await this.getState();
          if (fresh && fresh.phase !== "switching") {
            await this.setControl({ ...ctl, mode: "inline" });
          } else if (fresh && fresh.phase === "switching") {
            // If exchange has not happened, restore inline mode and clear the interrupted state.
            const srcNow = (await this.tableEngine(this.names.source)).toLowerCase();
            if (srcNow === "mergetree" && !(e instanceof DOMException) && !(e instanceof TypeError)) {
              await this.setControl({ ...ctl, mode: "inline" });
              await this.setState("backfilling", state.last_ms, state.last_id);
            }
          }
          throw e;
        }
      }

      // Post-exchange (normal path after EXCHANGE, or recovery after a crash between exchange and finalize).
      const postState = await this.getState();
      if (!postState) throw new Error("migration state disappeared");
      const postDetail = this.parseDetail(postState);
      ctl = await this.ensureControl();
      const savedVerify = postDetail.verify as VerifyStats | undefined;
      if (!preLayout && postState.phase === "switched") {
        const p = (postDetail.post as VerifyStats | undefined) ?? await this.verifyTables(this.names.view, this.names.source);
        if (!p.ok) throw new Error(`post-verification failed: ${JSON.stringify(p)}`);
        if (!savedVerify) throw new Error("switched state has no verification evidence");
        if (ctl.mode === "switching") {
          await this.setControl({ ...ctl, mode: "dedup", active_table: this.names.requests, generation: Number(postDetail.generation) });
        } else if (ctl.mode !== "dedup" || ctl.generation !== postDetail.generation) throw new Error("inconsistent storage control");
        return { backup: this.names.view, verify: savedVerify, post: p };
      }
      if (postState.phase !== "switching" || ctl.mode !== "switching") throw new Error("missing switch intent");
      await this.drainWriters({ ...opts, drainMs: 0 });
      // Reconcile rows that reached the old table during drain/exchange and verify the live view.
      const late = await this.reconcileMissing(this.names.view, this.names.requests, opts);
      if (late) this.log(opts, `switch reconciled ${late} late rows from backup`);
      const post = await this.verifyTables(this.names.view, this.names.source);
      if (!post.ok) throw new Error(`post-switch verification failed: ${JSON.stringify(post)}`);
      if (!savedVerify || !savedVerify.ok) throw new Error("pre-switch verification evidence is missing");
      const nextGen = typeof postDetail.generation === "number" ? postDetail.generation : ctl.generation + 1;
      await this.setState("switched", postState.last_ms, postState.last_id, JSON.stringify({
        backup: this.names.view, source: this.names.source, base: this.names.requests,
        attachments: this.names.attachments, view: this.names.view, generation: nextGen, verify: savedVerify, post,
      }));
      ctl = await this.ensureControl();
      await this.setControl({
        ...ctl, mode: "dedup", generation: nextGen,
        source_table: this.names.source, requests_table: this.names.requests,
        attachments_table: this.names.attachments, view_table: this.names.view,
        dictionary_table: this.names.dict, active_table: this.names.requests,
      });
      this.log(opts, `switched atomically: backup=${this.names.view} verify=${JSON.stringify(post)}`);
      return { backup: this.names.view, verify: savedVerify, post };
    } finally { await release(); }
  }

  private async missingKeysForCopy(from: string, existing: string, limit: number): Promise<{ ms: number; id: string }[]> {
    const out = await this.ch.query(`SELECT toUnixTimestamp64Milli(v.ts) AS ms, toString(v.id) AS id
FROM ${from} AS v LEFT ANTI JOIN ${existing} AS e ON v.id = e.id
ORDER BY v.ts, v.id LIMIT ${limit} FORMAT TabSeparated`, 300_000);
    return out.split("\n").filter(Boolean).map(line => {
      const [msS, id] = line.split("\t");
      const ms = Number(msS);
      if (!Number.isFinite(ms) || !ID_RE.test(id)) throw new Error("unexpected join key");
      return { ms, id };
    });
  }

  private async copyMissing(fromView: string, toTable: string, opts: MigrationOptions): Promise<number> {
    const batch = Math.min(opts.batchRows ?? 8, 8);
    const cols = REQUEST_COLUMNS.join(", ");
    let copied = 0;
    for (;;) {
      const keys = await this.missingKeysForCopy(fromView, toTable, batch);
      if (!keys.length) break;
      const tuples = keys.map(k => `(fromUnixTimestamp64Milli(${k.ms}, 'UTC'), toUUID('${k.id}'))`).join(", ");
      await this.ch.query(`INSERT INTO ${toTable} (${cols}) SELECT ${cols} FROM ${fromView}
WHERE (ts, id) IN (${tuples}) ORDER BY ts, id LIMIT ${keys.length} SETTINGS max_threads=1, max_block_size=2, max_memory_usage=900000000`, 300_000);
      copied += keys.length;
      if (copied % 100 === 0) this.log(opts, `copied ${copied} rows from ${fromView}`);
    }
    return copied;
  }

  async rollback(opts: MigrationOptions): Promise<{ copied: number; backup: string; archiveView: string; verify: VerifyStats }> {
    await this.requireAtomic();
    await this.preflight(opts);
    const release = await this.acquireLock();
    try {
      const state = await this.getState();
      if (!state) throw new Error("no migration state");
      let detail = this.parseDetail(state);
      let ctl = await this.ensureControl();
      const srcEngine = (await this.tableEngine(this.names.source)).toLowerCase();
      const viewEngine = (await this.tableEngine(this.names.view)).toLowerCase();
      // Legacy adoption: older state language stored the backup under a unique table name.
      if (srcEngine === "view" && !viewEngine && typeof detail.backup === "string" && detail.backup !== this.names.view) {
        if (!/^[a-zA-Z_][a-zA-Z0-9_]*$/.test(baseOf(detail.backup)) || dbOf(detail.backup) !== dbOf(this.names.source)) throw new Error("invalid backup identifier");
        const backupEngine = (await this.tableEngine(detail.backup)).toLowerCase();
        if (backupEngine && backupEngine !== "view") {
          await this.ch.query(`RENAME TABLE ${detail.backup} TO ${this.names.view}`);
          detail = { ...detail, backup: this.names.view };
        }
      }
      const srcEngine2 = (await this.tableEngine(this.names.source)).toLowerCase();
      const viewEngine2 = (await this.tableEngine(this.names.view)).toLowerCase();
      const preLayout = srcEngine2 === "view" && viewEngine2 === "mergetree";
      const postLayout = srcEngine2 === "mergetree" && viewEngine2 === "view";
      if (!preLayout && !postLayout) throw new Error(`unexpected rollback layout: source=${srcEngine2 || "missing"} view=${viewEngine2 || "missing"}`);
      let preStats: VerifyStats | undefined = detail.verify as VerifyStats | undefined;

      if (preLayout) {
        if (ctl.mode !== "dedup" && ctl.mode !== "switching") throw new Error("storage mode conflicts with rollback layout");
        if (state.phase === "rolled_back") throw new Error("already rolled back");
        if (state.phase !== "switched" && state.phase !== "rolling_back") throw new Error(`nothing to roll back: state ${state.phase}`);
        const backupTable = this.names.view;
        if (ctl.mode !== "switching") {
          await this.setControl({ ...ctl, mode: "switching" });
        }
        await this.drainWriters(opts);
        try {
          const copied = await this.copyMissing(this.names.source, backupTable, opts);
          const stats = await this.verifyTables(this.names.source, backupTable);
          if (!stats.ok) throw new Error(`rollback pre-verification failed: ${JSON.stringify(stats)}`);
          preStats = stats;
          const nextGen = ctl.generation + 1;
          await this.setState("rolling_back", state.last_ms, state.last_id, JSON.stringify({
            action: "rollback", archiveView: this.names.view, backup: this.names.view,
            source: this.names.source, base: this.names.requests, attachments: this.names.attachments,
            generation: nextGen, verify: stats, preCopied: copied,
          }));
          await this.drainWriters({ ...opts, drainMs: 0 });
          await this.ch.query(`EXCHANGE TABLES ${this.names.source} AND ${this.names.view}`);
          this.log(opts, `exchanged ${this.names.source} <-> ${this.names.view}`);
        } catch (e) {
          const fresh = await this.getState();
          if (fresh && fresh.phase !== "rolling_back") {
            const srcNow = (await this.tableEngine(this.names.source)).toLowerCase();
            if (srcNow === "view") await this.setControl({ ...ctl, mode: "dedup" });
          }
          throw e;
        }
      }

      const postState = await this.getState();
      if (!postState) throw new Error("migration state disappeared");
      const postDetail = this.parseDetail(postState);
      ctl = await this.ensureControl();
      if (!preLayout && postState.phase === "rolled_back") {
        const p = (postDetail.post as VerifyStats | undefined) ?? await this.verifyTables(this.names.view, this.names.source);
        if (!p.ok) throw new Error(`rollback post-verification failed: ${JSON.stringify(p)}`);
        if (!postDetail.verify) throw new Error("rolled back state has no verification evidence");
        if (ctl.mode === "switching") {
          await this.setControl({ ...ctl, mode: "inline", active_table: this.names.source, generation: Number(postDetail.generation) });
        } else if (ctl.mode !== "inline" || ctl.generation !== postDetail.generation) throw new Error("inconsistent storage control");
        return { copied: 0, backup: this.names.source, archiveView: this.names.view, verify: p };
      }
      if (postState.phase !== "rolling_back" || ctl.mode !== "switching") throw new Error("missing rollback intent");
      await this.drainWriters({ ...opts, drainMs: 0 });
      const late = await this.copyMissing(this.names.view, this.names.source, opts);
      if (late) this.log(opts, `rollback copied ${late} late rows`);
      const verify = await this.verifyTables(this.names.view, this.names.source);
      if (!verify.ok) throw new Error(`rollback post-verification failed: ${JSON.stringify(verify)}`);
      const savedPre = (postDetail.verify as VerifyStats | undefined) ?? preStats;
      if (!savedPre || !savedPre.ok) throw new Error("rollback pre-verification evidence is missing");
      const nextGen = typeof postDetail.generation === "number" ? postDetail.generation : ctl.generation + 1;
      await this.setState("rolled_back", postState.last_ms, postState.last_id, JSON.stringify({
        archiveView: this.names.view, backup: this.names.source, source: this.names.source,
        base: this.names.requests, attachments: this.names.attachments, view: this.names.view,
        generation: nextGen, verify: savedPre, post: verify, late,
      }));
      ctl = await this.ensureControl();
      await this.setControl({
        ...ctl, mode: "inline", generation: nextGen,
        source_table: this.names.source, requests_table: this.names.requests,
        attachments_table: this.names.attachments, view_table: this.names.view,
        dictionary_table: this.names.dict, active_table: this.names.source,
      });
      this.log(opts, `rolled back atomically: archiveView=${this.names.view}, verify=${JSON.stringify(verify)}`);
      return { copied: (typeof postDetail.preCopied === "number" ? postDetail.preCopied : 0) + late, backup: this.names.source, archiveView: this.names.view, verify };
    } finally { await release(); }
  }
}
