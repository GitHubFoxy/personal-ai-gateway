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

Without a `spool` block, or with `spool.enabled: false`, pending captures
stay in memory. An inline writer without an `attachments` block only needs
INSERT. A timeout is retried without an id lookup. A lost ACK can therefore
produce duplicates and a crash can lose queued captures in this mode.

To enable durable replay, set `spool.enabled: true`. For compatibility with
existing spool configurations, a present block without `enabled` also enables
it. Before listening the writer tests SELECT on the id column of its target.
Provision this narrow permission separately. Reuse one private directory per
writer across restarts. Drain pending files before disabling replay. The
default directory is `spool` beside the config file. Keep it outside Git.
Files contain sensitive request and response data.

A durable capture uses an exclusive 0600 temporary file in a 0700 directory.
The writer syncs the file, renames it and syncs the directory. A retry or
recovered entry first checks for a committed id. All writer requests use the
same HTTP session on one ClickHouse server with synchronous inserts. Never
share a spool directory between processes.

- Each POST reserves one entry and a byte budget before forwarding. Defaults
  are 10,000 entries and 1 GiB. Define R as the smaller of Content-Length and
  32 MiB (32 MiB for chunked input), and C as the response capture ceiling.
  Allow 384 KiB per POST for metadata. Budget for pending rows separately.
  The reservation is capped at the queue limit. The measured request plus
  the response allowance must fit before forwarding, or the POST gets 503.
- In memory, allow `3 × R + C + 384 KiB`. The request factor covers replacement
  characters when decoding invalid UTF-8. Pending rows retain body strings,
  charged by UTF-8 length, plus JSON metadata. Escaping happens at INSERT.
  Six small concurrent POSTs with C = 32 MiB need about 195 MiB of budget.
  This accounts for payloads, not process RSS or temporary serialization buffers.
- On disk, allow `6 × (R + C) + 384 KiB` for JSON escaping. Pending files and
  emergency RAM copies count by serialized size, excluding filesystem overhead.
  For six concurrent POSTs with Content-Length up to 1 KiB each and
  `responseCaptureBytes: 1048576`, reserve about 38.3 MiB. A 64 MiB queue
  leaves over 25 MiB for backlog. Recalculate for chunked requests or a
  larger capture ceiling. Six small POSTs at the full 32 MiB ceiling need
  over 1,154 MiB before backlog.
- The response capture ceiling defaults to 32 MiB. For small queues without
  an explicit `responseCaptureBytes`, it is reduced at startup to at most
  one twelfth of the bytes remaining after 256 KiB for metadata. A warning
  reports a reduced ceiling. Capture limits set `truncated` and never shorten
  the forwarded stream.
- On a storage failure, the writer pauses new POSTs and reports 503 on health
  checks. Accepted captures use their reserved space in RAM. The writer retries
  disk publication and direct database delivery. Failed deletions are retried
  separately from inserts. Restore the original directory and permissions.
  A new directory at the same path will not be treated as the original.
  Loss is possible if both destinations fail and the process dies before repair.
- `insertTimeoutMs` and `shutdownTimeoutMs` default to 30 s,
  `backpressureTimeoutMs` to 10 s and `flushIntervalMs` to 2 s.
  Flushes load up to 128 entries or 8 MiB at a time, allowing one larger entry.
- On SIGTERM/SIGINT, normal streams may finish. The writer reserves the last
  quarter of the deadline (up to one second) for final delivery. It snapshots
  open captures exactly once before forcing a close. A complete Responses SSE
  event keeps its response status. An interrupted stream is flagged as truncated.
  Forced closure or undelivered captures cause a nonzero exit. SIGKILL before the
  capture is synced cannot be recovered.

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
that batch. Before publishing markers it verifies that the dictionary resolves
every reference with the expected length and SHA-256, including when all
attachments already exist. A failed probe (including a missing dictGet grant)
keeps the original request inline. Reload after manual repairs.

For large bodies pass these settings on the individual query or client session.
They keep the existing SQL shape and require no extra table permissions.
External sorting uses temporary disk space.

```sql
SETTINGS max_execution_time=60, max_memory_usage=900000000,
         max_threads=2, max_final_threads=1, max_block_size=1,
         preferred_block_size_bytes=65536,
         max_bytes_before_external_sort=8000000,
         max_bytes_before_remerge_sort=1000000
```

The view pairs literal fragments with resolved payloads in parallel arrays.
This avoids copying an entire array of payloads for every marker. It still
validates each marker. On ClickHouse 26.10, enabling analyzer_inline_views
did not push filters through the sealed DEFINER view. Budget for a full scan
even for one page. Query limits apply per execution and do not guarantee
completion on a loaded server.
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
SETTINGS max_threads=2, max_final_threads=1, max_block_size=1, max_memory_usage=900000000, max_execution_time=60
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
queries in `system.processes` and the pending queue in `system.asynchronous_inserts`.
Use a single ClickHouse server and synchronous inserts throughout.

### Required writer fence

Before either switch or rollback, including a retry, follow these steps.

1. Stop and drain legacy writers, external importers and scheduled jobs. Prevent
   restarts and block their write access at the access-control or network layer.
   Include every entry point to the source, helper, base and attachment tables.
   Keep the migration account available. Do not rely on a quiet period.
2. Confirm that old credentials cannot submit inserts, and that delayed writes,
   buffers and asynchronous batches have drained. Keep the fence in force until
   post-verification and control publication finish. A crash does not release it.
3. Set `clickhouse.readUser` and `readPassFile` to a separate existing reader
   on the same server. Run preflight. It tests system-table access and checks
   that a short SELECT under the reader is visible to the migrator. It checks
   active and queued inserts, including untagged ones. No grants are issued.
4. Only after these steps use `--writers-fenced` for the intended operation.
   The flag attests to the external block. The command repeats preflight and
   checks active inserts around EXCHANGE. Neither polling nor a generation
   check can stop an arbitrary external writer from starting a future insert.
5. Resume writers one at a time with the verified configuration and generation.
   Never restore write access to the archived table or an obsolete writer.

```sh
node src/migrate.ts status   --config /path/to/front/config.json
node src/migrate.ts prepare  --config /path/to/front/config.json --apply --expect-url http://127.0.0.1:8123
node src/migrate.ts backfill --config /path/to/front/config.json --apply --expect-url http://127.0.0.1:8123
node src/migrate.ts verify   --config /path/to/front/config.json --apply --expect-url http://127.0.0.1:8123
node src/migrate.ts preflight --writers-fenced --config /path/to/front/config.json
node src/migrate.ts switch   --writers-fenced --config /path/to/front/config.json --apply --expect-url http://127.0.0.1:8123 --drain-ms 2000
node src/migrate.ts rollback --writers-fenced --config /path/to/front/config.json --apply --expect-url http://127.0.0.1:8123 --drain-ms 2000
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

A configured frontend checks control at startup and inside each controlled
insert. Mode, table mapping and generation must match. A legacy frontend
without an `attachments` block has no generation check and must stay fenced.
After switch, set `attachments.deduplicate: true` and restart the controlled
writer with its original spool directory to replay any pending rows.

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
  "enabled": true,
  "maxBytes": 1073741824,
  "responseCaptureBytes": 33554432,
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
PAG_TEST_READER=test_reader \
PAG_TEST_READER_PASSWORD_FILE=/path/to/private/reader.pass \
npm run test:integration
```

For pre-provisioned grants choose a fresh eight-character lowercase hex
`PAG_TEST_RUN`. For each fixture name in the suite, grant the collection user
SELECT on the exact `it_<run>_<fixture>_attachments` table in the test database.
Set `PAG_TEST_COLLECTION` to that named collection. For the cutover visibility check and isolation tests set
`PAG_TEST_READER` and `PAG_TEST_READER_PASSWORD_FILE` for a separate account
with SELECT only on `it_<run>_switch_requests`. No database-wide grants are needed.

Never point these tests at a production ClickHouse database: they create and
clean up uniquely named synthetic tables and dictionaries in the configured
test database.
