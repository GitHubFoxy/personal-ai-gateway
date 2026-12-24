/**
 * ClickHouse storage definitions for optional request-body attachment dedup.
 * Table and dictionary names are validated identifiers; SQL contains no request data.
 */

export const REQUEST_COLUMNS = [
  "ts", "id", "kind", "method", "path", "status", "duration_ms", "ttft_ms",
  "client_ip", "user_agent", "session_id", "model", "stream", "upstream",
  "error", "truncated", "req_headers", "req_body", "res_headers", "res_body",
] as const;

export const DEDUP_COLUMN = "_req_body_dedup";
const IDENT = /^[A-Za-z_][A-Za-z0-9_]*\.[A-Za-z_][A-Za-z0-9_]*$/;

export type AttachmentSettings = {
  /** Front writer mode; false/absent keeps the original inline pag.requests behavior. */
  deduplicate?: boolean;
  /** Minimum base64 payload size in bytes. */
  minBytes?: number;
  maxAttachments?: number;
  maxMarkers?: number;
  sourceTable?: string;
  requestsTable?: string;
  attachmentsTable?: string;
  stateTable?: string;
  viewTable?: string;
  controlTable?: string;
  lockTable?: string;
  dictionaryName?: string;
  /** Invoker allows predicate pushdown for readers already authorized on the base and dictionary. */
  viewSecurity?: "definer" | "invoker";
  dictionarySourceCollection?: string;
  dictionaryLifetimeSec?: number;
  dictionaryCacheCells?: number;
};

export type StorageNames = {
  source: string;
  requests: string;
  attachments: string;
  state: string;
  view: string;
  dict: string;
  control: string;
  lock: string;
};

export function checkedTableName(value: string | undefined, fallback: string, label: string): string {
  const name = value ?? fallback;
  if (!IDENT.test(name)) throw new Error(`${label}: expected database.table identifier`);
  return name;
}

export function storageNames(settings: AttachmentSettings = {}): StorageNames {
  return {
    source: checkedTableName(settings.sourceTable, "pag.requests", "sourceTable"),
    requests: checkedTableName(settings.requestsTable, "pag.requests_data", "requestsTable"),
    attachments: checkedTableName(settings.attachmentsTable, "pag.request_attachments", "attachmentsTable"),
    state: checkedTableName(settings.stateTable, "pag.request_dedup_state", "stateTable"),
    view: checkedTableName(settings.viewTable, "pag.requests_dedup_view", "viewTable"),
    dict: checkedTableName(settings.dictionaryName, "pag.request_attachment_lookup", "dictionaryName"),
    control: checkedTableName(settings.controlTable, "pag.request_storage_control", "controlTable"),
    lock: checkedTableName(settings.lockTable, "pag.request_migration_lock", "lockTable"),
  };
}

export function dbOf(table: string): string {
  return table.slice(0, table.indexOf("."));
}

export function baseOf(table: string): string {
  return table.slice(table.indexOf(".") + 1);
}

function sqlString(s: string): string {
  return "'" + s.replace(/\\/g, "\\\\").replace(/'/g, "\\'") + "'";
}

export function createAttachmentsTableSql(table: string): string {
  return `CREATE TABLE IF NOT EXISTS ${table} (
    session_id String,
    hash String,
    length UInt64,
    data String CODEC(ZSTD(3)),
    inserted_at DateTime64(3, 'UTC') DEFAULT now64(3)
) ENGINE = ReplacingMergeTree(inserted_at)
ORDER BY (session_id, hash)`;
}

export function createRequestsDataTableSql(table: string): string {
  return `CREATE TABLE IF NOT EXISTS ${table} (
    ts          DateTime64(3, 'UTC'),
    id          UUID,
    kind        LowCardinality(String),
    method      LowCardinality(String),
    path        String,
    status      UInt16,
    duration_ms UInt32,
    ttft_ms     UInt32,
    client_ip   String,
    user_agent  String,
    session_id  String,
    model       String,
    stream      UInt8,
    upstream    String,
    error       String,
    truncated   UInt8,
    req_headers String CODEC(ZSTD(3)),
    req_body    String CODEC(ZSTD(3)),
    res_headers String CODEC(ZSTD(3)),
    res_body    String CODEC(ZSTD(3)),
    _req_body_dedup UInt8 DEFAULT 0
) ENGINE = ReplacingMergeTree
PARTITION BY toYYYYMM(ts)
ORDER BY (ts, id)`;
}

export const CONTROL_NAME = "storage";

export function createControlTableSql(table: string): string {
  return `CREATE TABLE IF NOT EXISTS ${table} (
    name String,
    mode LowCardinality(String),
    generation UInt64,
    source_table String,
    requests_table String,
    attachments_table String,
    view_table String,
    dictionary_table String,
    active_table String,
    updated_at DateTime64(6, 'UTC') DEFAULT now64(6)
) ENGINE = ReplacingMergeTree(updated_at)
ORDER BY name`;
}

export function createStateTableSql(table: string): string {
  return `CREATE TABLE IF NOT EXISTS ${table} (
    name String,
    phase String,
    last_ts DateTime64(3, 'UTC'),
    last_id UUID,
    detail String,
    updated_at DateTime64(6, 'UTC') DEFAULT now64(6)
) ENGINE = ReplacingMergeTree(updated_at)
ORDER BY name`;
}

export type DictionarySource = {
  collection: string;
  lifetimeSec?: number;
  cacheCells?: number;
  settings?: AttachmentSettings;
};

export function createDictionarySql(dict: string, attachmentsTable: string, src: DictionarySource): string {
  const s = src.settings ?? {};
  const collection = src.collection ?? s.dictionarySourceCollection ?? "";
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(collection)) {
    throw new Error("attachments.dictionarySourceCollection is required (a configured read-only named collection)");
  }
  const lifetime = s.dictionaryLifetimeSec ?? src.lifetimeSec ?? 300;
  const cells = s.dictionaryCacheCells ?? src.cacheCells ?? 4096;
  if (!Number.isInteger(lifetime) || lifetime < 1) throw new Error("dictionaryLifetimeSec must be positive");
  if (!Number.isInteger(cells) || cells < 1) throw new Error("dictionaryCacheCells must be positive");
  return `CREATE OR REPLACE DICTIONARY ${dict} (
    session_id String,
    hash String,
    length UInt64,
    data String
) PRIMARY KEY (session_id, hash, length)
SOURCE(CLICKHOUSE(
    NAME ${collection}
    QUERY ${sqlString(`SELECT session_id, hash, length, data FROM ${attachmentsTable} FINAL WHERE {condition}`)}
))
LAYOUT(COMPLEX_KEY_CACHE(SIZE_IN_CELLS ${cells}))
LIFETIME(${lifetime})`;
}

/**
 * Restored view. Marker payloads are looked up in a bounded cache dictionary,
 * then length and SHA-256 are verified in SQL for every marker. Metadata-only
 * queries prune req_body and the lookup subqueries.
 */
export function restoreRequestBodySql(alias = "u"): string {
  const invalid = `(${alias}.${DEDUP_COLUMN} != 1 OR length(${alias}.parts) < 3 OR length(${alias}.parts) % 2 = 0 OR has(${alias}.bad, 1))`;
  return `if(${alias}.${DEDUP_COLUMN} = 0, ${alias}.req_body,
      if(${invalid},
         cast(throwIf(${alias}.${DEDUP_COLUMN} != 0 AND ${invalid}, 'missing attachment or corrupt attachment') AS String),
         arrayStringConcat(arrayMap((p, m) -> concat(p, m),
             arrayFilter((p, i) -> i % 2 = 1, ${alias}.parts, arrayEnumerate(${alias}.parts)),
             arrayPushBack(${alias}.markers, '')), '')
      ))`;
}

export function createRestoredViewSql(view: string, requestsTable: string, attachmentsTable: string, dictName = "pag.request_attachment_lookup",
  security: AttachmentSettings["viewSecurity"] = "definer"): string {
  if (security !== "definer" && security !== "invoker") throw new Error("invalid viewSecurity");
  const clause = security === "invoker" ? "SQL SECURITY INVOKER" : "DEFINER = CURRENT_USER SQL SECURITY DEFINER";
  const columns = REQUEST_COLUMNS.map(c => {
    if (c === "req_body") return `${restoreRequestBodySql("u")} AS req_body`;
    return `u.${c}`;
  }).join(", ");
  void attachmentsTable;
  const dictSql = sqlString(dictName);
  return `CREATE OR REPLACE VIEW ${view} ${clause} AS
SELECT ${columns}
FROM (
    SELECT q.*,
        arrayMap(t -> dictGetOrDefault(${dictSql}, 'data',
            (q.session_id, splitByChar(':', t)[1], toUInt64OrZero(splitByChar(':', t)[2])), char(1)), q.tokens) AS markers,
        arrayMap((m, t) -> toUInt8(
            m = char(1) OR NOT match(t, '^[0-9a-f]{64}:[1-9][0-9]*$')
            OR length(m) != toUInt64OrZero(splitByChar(':', t)[2])
            OR lower(hex(SHA256(m))) != lower(splitByChar(':', t)[1])
        ), markers, q.tokens) AS bad
    FROM (
        SELECT p.*,
            if(p.${DEDUP_COLUMN} = 0, CAST([], 'Array(String)'),
               arrayFilter((part, i) -> i % 2 = 0, p.parts, arrayEnumerate(p.parts))) AS tokens
        FROM (
            SELECT r.*, splitByChar(char(0), if(r.${DEDUP_COLUMN} = 1, r.req_body, '')) AS parts
            FROM ${requestsTable} AS r FINAL
        ) AS p
    ) AS q
) AS u`;
}

export function checkedEndpoint(value: string): string {
  let url: URL;
  try { url = new URL(value); } catch { throw new Error("invalid ClickHouse endpoint"); }
  if (!["http:", "https:"].includes(url.protocol) || url.username || url.password || url.search || url.hash) {
    throw new Error("expected a ClickHouse endpoint without credentials or parameters");
  }
  return url.href;
}

export async function clickHouseError(response: Response): Promise<Error> {
  const code = response.headers.get("X-ClickHouse-Exception-Code");
  let hint = code === "60" ? "UNKNOWN_TABLE" : code === "57" ? "already exists" : "";
  // ClickHouse uses 395 for every throwIf. Distinguish only known messages.
  // Never include server text, SQL, or data fragments in an exception.
  const reader = response.body?.getReader();
  if (reader) {
    try {
      if (code === "395") {
        let prefix = "";
        while (prefix.length < 512) {
          const { done, value } = await reader.read();
          if (done) break;
          prefix += Buffer.from(value.subarray(0, 512 - prefix.length)).toString("latin1");
        }
        for (const known of ["missing attachment or corrupt attachment", "inactive writer generation"]) {
          if (prefix.includes(known)) { hint = known; break; }
        }
      }
    } catch { /* the HTTP status still identifies the failure */ }
    finally { void reader.cancel().catch(() => {}); }
  }
  return new Error(`ClickHouse HTTP ${response.status} Code: ${code && /^\d+$/.test(code) ? code : "unknown"} ${hint} [redacted]`);
}

// These are the wire types of the JSON rows. ClickHouse converts the UTC timestamp
// and LowCardinality columns to the destination types during INSERT SELECT.
export function writerInsert(names: StorageNames, table: string, generation: number | null, dedup: boolean): string {
  if (generation === null) return `INSERT INTO ${table} FORMAT JSONEachRow`;
  if (!Number.isSafeInteger(generation) || generation < 0) throw new Error("invalid writer generation");
  const types: Record<string, string> = {
    ts: "DateTime64(3)", id: "UUID", status: "UInt16", duration_ms: "UInt32", ttft_ms: "UInt32",
    stream: "UInt8", truncated: "UInt8", [DEDUP_COLUMN]: "UInt8", length: "UInt64",
  };
  const columns = table === names.attachments ? ["session_id", "hash", "length", "data"]
    : dedup ? [...REQUEST_COLUMNS, DEDUP_COLUMN] : REQUEST_COLUMNS;
  const schema = columns.map(c => `${c} ${types[c] ?? "String"}`).join(", ");
  const active = dedup ? names.requests : names.source;
  return `INSERT INTO ${table} (${columns.join(", ")})
    SELECT * FROM input('${schema}')
    WHERE throwIf((SELECT count() FROM ${names.control} FINAL WHERE name = 'storage'
      AND generation = ${generation} AND mode = '${dedup ? "dedup" : "inline"}'
      AND active_table = '${active}' AND source_table = '${names.source}'
      AND requests_table = '${names.requests}' AND attachments_table = '${names.attachments}'
      AND view_table = '${names.view}' AND dictionary_table = '${names.dict}') != 1,
      'inactive writer generation') = 0 FORMAT JSONEachRow`;
}
