# Optional request-body attachment deduplication

PAG stores every request body in `pag.requests.req_body`. Long agent
conversations repeatedly send the same large base64 images and files in each
request, so much of that storage is the same payload repeated inside one
session. This optional feature stores each large base64 payload once per session
in a side table and keeps short references in `req_body`. Reads through
`pag.requests` return the original bytes, so `pag-query`, `/pag/logs`, and
existing analytics do not need to change.

The feature is **off by default**. Without `attachments.deduplicate: true`,
`pag-front` writes inline bodies into `pag.requests` as before. Proxying,
routing, decisions, client keys, authorization, and `/pag/logs` semantics are
unchanged when the feature is not configured.

## Durability and writer safety

`pag-front` writes every pending row to a private per-row spool file before it
enters the in-memory queue. Files are created with mode `0600` under a `0700`
directory. The writer syncs each file, renames it atomically, then syncs the directory. A successful ClickHouse insert
removes the files; an insert failure or timeout leaves them in place and retries
without dropping the oldest entries. On startup all pending spool files are
replayed. Use one writer per spool directory. Files contain sensitive bodies.
Keep this directory outside source control and use a local filesystem with durable rename.

- `spool.dir` defaults to `<config directory>/spool`; set it to a private path.
- `spool.maxBytes` (64 MiB) and `spool.maxEntries` (10,000) control admission.
  The byte threshold includes the request estimate and pending files. Responses
  and escaping can take already admitted requests over this threshold. Reserve
  disk headroom for in-flight requests. Only file metadata stays in the queue.
  Flushes load up to 128 entries or 8 MiB at a time, plus space for one oversized row.
  When full, new POSTs receive HTTP 503 backpressure before they are
  forwarded instead of silently dropping accepted rows.
- `spool.insertTimeoutMs` (30 s), `spool.shutdownTimeoutMs` (30 s),
  `spool.backpressureTimeoutMs` (10 s), and `spool.flushIntervalMs` (2 s)
  bound waits.
- On SIGTERM/SIGINT the server stops accepting connections, waits for active
  requests and in-flight inserts, then drains all queued batches. It exits 0
  only after the spool is empty; otherwise it exits nonzero and leaves the
  spool files for recovery on the next start.
- A retry or recovered batch first checks existing request `id`s in ClickHouse
  and skips rows that are already stored, so a lost ACK after a successful
  insert does not duplicate rows. Attachment retries validate the stored
  `length(data)` and `SHA256(data)` equal to the content-addressed key; a
  missing or corrupted row is reinserted before any request row references it.

Durability starts when a completed capture is synced. A process kill during
an upstream request, exhausted disk space, or a filesystem failure can prevent
capture. Monitor free space and nonzero exits. Retry probes and inserts use a
shared ClickHouse HTTP session per source with synchronous inserts. This
serializes retries with a previous timed-out query on the same server and user.

## What gets deduplicated

`src/attachments.ts` processes only request bodies that are:

- valid JSON and not marked `truncated`;
- associated with a non-empty `session_id`;
- free of literal NUL bytes;
- contain a standard padded base64 payload of at least `minBytes` bytes
  (default 4096), either as a whole JSON string value (for example
  `source.data`) or after `data:...;base64,` in a data URL.

The base64 payload is hashed with SHA-256 and replaced with a marker
`\0<hash>:<length>\0`. The exact payload is stored in
`pag.request_attachments` keyed by `(session_id, hash)`. Buckets never cross
sessions. Missing sessions, truncated bodies, malformed JSON, invalid base64,
raw NUL bytes, or limit-exceeding bodies stay inline unchanged. Repeated
fragments inside the same body create one stored attachment and several
markers; restoration preserves order.

Raw NUL cannot occur in valid JSON, so original text cannot collide with a
marker. Arbitrary `String` bytes (including `0xff`, tabs, newlines, and NUL)
are preserved by the migration path using byte-oriented TabSeparated transport
(`src/migration.ts`), not UTF-8 JSON/TextDecoder decoding.

## Schema and SQL compatibility

`node src/migrate.ts prepare` creates:

| Object | Purpose |
|---|---|
| `pag.request_attachments` | unique deduplicated payloads (`session_id, hash, length, data`) |
| `pag.requests_data` | base request table with original columns plus internal `_req_body_dedup` |
| `pag.request_dedup_state` | resumable migration cursor, phase, and verification evidence |
| `pag.request_storage_control` | active schema mode (`inline`, `switching`, `dedup`), generation, and active table |
| `pag.request_migration_lock` | short-lived atomic migration mutex (created while a command runs) |
| `pag.request_attachment_lookup` | bounded cache dictionary used by the restored view |
| `pag.requests_dedup_view` | helper view renamed by atomic `EXCHANGE TABLES` on switch |

The base tables use `ReplacingMergeTree` so retried inserts and concurrent
attachment writes do not create duplicate rows. The restored view resolves
markers through `dictGetOrDefault` and verifies **length and SHA-256 of every
restored attachment in SQL**; a missing or corrupt attachment raises
`missing attachment or corrupt attachment` instead of returning partial bytes.
The view exposes the same 20 column names, types, and order as the original
`pag.requests`.

Metadata-only queries prune the marker parser, dictionary lookup, and
`req_body` expressions, keeping `/pag/logs` and metadata queries fast.
Queries that materialize `req_body` reconstruct bodies in SQL; they do more
work than inline reads and can use more memory, so bound or filter such queries
in production. Queries against `pag.requests_data` directly see the internal
encoded form.

### Dictionary source without embedded passwords

The dictionary source uses a ClickHouse **named collection** configured
outside the repository and migration DDL. No password is included in DDL,
command lines, URLs, errors, or logs. Configure a read-only collection in
ClickHouse config, for example:

```xml
<clickhouse>
  <named_collections>
    <pag_attachments>
      <host>127.0.0.1</host>
      <port>9000</port>
      <user>attachment_reader</user>
      <password>...</password>
    </pag_attachments>
  </named_collections>
</clickhouse>
```

Use separate accounts. The collection user needs only `SELECT` on
`pag.request_attachments`. The analytics reader needs only `SELECT` on
`pag.requests`. The view uses `SQL SECURITY DEFINER` with the migration user
as definer. Keep this account available with `SELECT` on the base table and
`dictGet` on the lookup dictionary. Restrict changes to the view and dictionary
to trusted administrators. The writer checks existing ids and attachment
digests, reads control and the source engine, and reloads the one dictionary
when it stores a new payload. Do not grant the analytics reader those privileges.

ClickHouse can seal a definer view, applying filters after reconstructing the
entire table. This affects even a lookup by id. When all existing readers
already have SELECT on the request base and dictGet on the lookup dictionary,
set `attachments.viewSecurity` to `"invoker"` **before prepare** to enable
index filtering. The dictionary source user still needs only the attachment
table. Check the execution plan and test every reader before switch. Keep
the default `"definer"` for view-only readers. Changing this setting can
break their access. The migrator never grants privileges.

Set `attachments.dictionarySourceCollection` to the collection name. Provision
the table-specific grants before prepare. Prepare replaces the dictionary and
probes a missing key to check source access. The dictionary reads the latest
version with `FINAL`. Its cell limit (default 4096) limits key count, not bytes.
Size it for payloads and available memory. Entries expire after the configured
lifetime (default 300 seconds). A reload clears cached misses after inserts.
A writer that cannot refresh the dictionary falls back to inline bodies for
that batch. After manual repairs reload the dictionary before validating reads.

For expensive scans set per-query limits, for example
`SETTINGS max_threads=1, max_block_size=4, max_memory_usage=900000000, max_execution_time=120`.
An unfiltered text search may still time out. Narrow the time range first.
For a long session filter by session id before using `argMax(req_body, ts)`.
The log list reads metadata only. For body pages, select a bounded set of keys
first and continue from the last `(ts, id)` pair. For example, use the
following shape with timestamp and UUID parameters:

```sql
SELECT ts, id, substring(req_body, 1, 200)
FROM requests
WHERE (ts, id) IN (
    SELECT ts, id FROM requests
    WHERE (ts, id) < ({cursor_ts:DateTime64(3)}, {cursor_id:UUID})
    ORDER BY ts DESC, id DESC LIMIT 16
)
ORDER BY ts DESC, id DESC
SETTINGS max_threads=1, max_block_size=4, max_memory_usage=900000000
```

With a sealed view this avoids sorting all bodies but may still scan them. A result LIMIT alone does
not limit the work of an aggregate or a text search.

## Migration protocol

Prerequisites: an **Atomic** database (for atomic `EXCHANGE TABLES`), the named
collection above, and a migration account allowed to create tables, views,
dictionaries, and the short-lived lock table. Mutating commands require
`--apply` and `--expect-url` matching `clickhouse.url`; the target is checked
before any write. Every mutating command acquires the atomic migration lock, so
two migrators cannot overlap. If a crashed process leaves the lock table, verify
the owner has exited, check for unfinished server queries and inspect the
actual layout and phase before dropping only that lock table and retrying.
A timeout is insufficient evidence of an abandoned lock. Use the same names
for every invocation. The migration account needs visibility of all writer
queries in `system.processes`. Stop legacy and external writers before cutover.
Use a single ClickHouse server and synchronous inserts throughout.

```sh
node src/migrate.ts status   --config /path/to/front/config.json
node src/migrate.ts prepare  --config /path/to/front/config.json --apply --expect-url http://127.0.0.1:8123
node src/migrate.ts backfill --config /path/to/front/config.json --apply --expect-url http://127.0.0.1:8123
node src/migrate.ts verify   --config /path/to/front/config.json --apply --expect-url http://127.0.0.1:8123
node src/migrate.ts switch   --config /path/to/front/config.json --apply --expect-url http://127.0.0.1:8123 --drain-ms 2000
node src/migrate.ts rollback --config /path/to/front/config.json --apply --expect-url http://127.0.0.1:8123 --drain-ms 2000
```

### Prepare and backfill

`prepare` creates side tables, control row (inline mode, generation 0 when the
source is a normal table), dictionary, and view without touching the existing
`pag.requests`. `backfill` streams rows in bounded byte-limited pages, writes
validated attachments before request rows, and resumes from state after
interruptions. It then reconciles **all missing ids** by anti-join regardless of
timestamp; the optional lookback is only an optimization and is not relied on
for correctness (`ts` is the start time of a long operation).

### Verify and switch

`verify` compares row counts, unique ids, missing/extra ids, and SHA-256 of
every column including the full `req_body`. It hashes the fixed-width column
digests per row and groups by id with small blocks and a memory limit; it records
the source fingerprint and result in state. `switch` requires verified state
and matching fingerprint.

Switching is a recoverable protocol around one atomic
`EXCHANGE TABLES source AND view` operation:

1. set control mode `switching` (the deduplicating frontend pauses writes and
   keeps its spool);
2. wait `--drain-ms`, then wait for registered writer queries to finish.
   Each controlled INSERT also checks the generation inside ClickHouse;
3. reconcile every source id missing from the new base, independent of `ts`;
4. run full verification; a failure restores inline control mode and does not
   claim a final status;
5. durably record the switch intent in state, then `EXCHANGE TABLES` atomically
   (the old table becomes the backup under `viewTable`, and the view becomes
   `pag.requests`);
6. reconcile late rows that landed in the backup during the exchange, run full
   post-verification, then save the verified outcome and publish the next
   generation in control. A retry completes interrupted publication.

If a handled failure cleared the intent, run backfill and verify again.
For a crash before the exchange, rerun `switch`. If it
fails after the exchange, rerun `switch` as well: the command inspects actual
object engines, completes reconciliation and verification, and finalizes
control/state idempotently. It never reports `switched` before full
verification. The old table is preserved as `attachments.viewTable`
(`pag.requests_dedup_view` by default).

The frontend checks control at startup and before each insert: mode and active
table must match its configuration, and the generation must not change. It
refuses to write to an inactive schema. The legacy inline frontend does not
check control unless an `attachments` block is configured; stop it (or drain
its spool) before the final switch, then set `attachments.deduplicate: true`
and restart `pag-front` with the same private spool directory. Pending
spool rows are replayed through the new active schema. If the old frontend
receives a request during the exchange, inserts into the view fail and remain
in its spool; restart with the new config replays them.

### Rollback

Rollback is the reverse recoverable protocol with atomic `EXCHANGE TABLES`:

1. stop (or pause/spool) the deduplicating front; set control mode
   `switching`;
2. drain, copy every id present in the active view but missing from the backup
   into the original table restoring inline `req_body` bytes, and run full
   verification;
3. record rollback intent, atomically `EXCHANGE TABLES` the active view and
   backup table so the inline table is active again and the view is preserved
   at `viewTable`;
4. reconcile late base rows from the archived view into the active table, run
   full verification, then finalize `mode=inline` with the next generation and
   phase `rolled_back`.

Rerunning `rollback` after a crash at any stage inspects the actual layout and
continues; the deduplicated base, attachments, dictionary, and archived view
are preserved (no history or backup is dropped). Legacy backups created under a
separate name are adopted without deleting them. To turn the feature off,
stop/restart the front with `attachments.deduplicate: false` after a verified
rollback; leave legacy inline writers stopped until the exchange completes.
If an inline front was started before the feature was configured and does not
check control, stop it before switching.

## Configuration

```json
"attachments": {
  "deduplicate": true,
  "minBytes": 4096,
  "maxAttachments": 512,
  "maxMarkers": 2048,
  "sourceTable": "pag.requests",
  "requestsTable": "pag.requests_data",
  "attachmentsTable": "pag.request_attachments",
  "stateTable": "pag.request_dedup_state",
  "viewTable": "pag.requests_dedup_view",
  "dictionaryName": "pag.request_attachment_lookup",
  "dictionarySourceCollection": "pag_attachments",
  "dictionaryLifetimeSec": 300,
  "dictionaryCacheCells": 4096,
  "controlTable": "pag.request_storage_control",
  "lockTable": "pag.request_migration_lock"
},
"spool": {
  "dir": "/private/path/pag-front-spool",
  "maxBytes": 67108864,
  "maxEntries": 10000,
  "insertTimeoutMs": 30000,
  "shutdownTimeoutMs": 30000,
  "backpressureTimeoutMs": 10000,
  "flushIntervalMs": 2000
}
```

All fields except `deduplicate`, `dictionarySourceCollection`, and an explicit
private `spool.dir` (or config-adjacent default) are optional with the defaults
shown. Table and dictionary names must be `database.table` identifiers.

## Tests

Unit, scanner, spool/SIGTERM, and fake-ClickHouse frontend tests run with the
normal suite:

```sh
npm test
```

Integration tests for isolation, atomic switch/rollback recovery, concurrent
migrators, late writes, arbitrary String bytes, attachment corruption, negative
cache handling, and limited read-only account access run only when a writable,
isolated ClickHouse test instance is configured:

```sh
PAG_TEST_CH_URL="http://127.0.0.1:${ISOLATED_HTTP_PORT}" \
PAG_TEST_CH_USER=test_migrator \
PAG_TEST_CH_PASSWORD_FILE=/path/to/private/test.pass \
PAG_TEST_CH_DATABASE=pag_integration \
npm run test:integration
```

For pre-provisioned grants choose a fresh eight-character lowercase hex
`PAG_TEST_RUN`. For each fixture name in the suite, grant the collection user
SELECT on the exact `it_<run>_<fixture>_attachments` table in the test database.
Set `PAG_TEST_COLLECTION` to that named collection. To test isolation set
`PAG_TEST_READER` and `PAG_TEST_READER_PASSWORD_FILE` for a separate account
with SELECT only on `it_<run>_switch_requests`. No database-wide grants are needed.

Never point these tests at a production ClickHouse database: they create and
clean up uniquely named synthetic tables and dictionaries in the configured
test database.
