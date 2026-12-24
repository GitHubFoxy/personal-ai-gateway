import assert from "node:assert/strict";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { Spool } from "../src/spool.ts";

const row = { id: "synthetic", ts: "2026-01-01", req_body: "a\0b" };
for (const operation of ["openSync", "writeSync", "fsyncSync", "renameSync", "unlinkSync"] as const) {
  test(`spool recovers from ${operation} without replaying an acknowledged row`, t => {
    const dir = fs.mkdtempSync(join(tmpdir(), "pag-spool-fault-"));
    const opts = { dir, maxBytes: 1024, maxEntries: 2 };
    const spool = new Spool(opts);
    const acknowledged = operation === "unlinkSync" ? spool.write(row) : undefined;
    const fault = t.mock.method(fs, operation, () => { throw new Error("storage unavailable"); });
    let entry;
    try {
      syncBuiltinESMExports();
      entry = acknowledged ?? spool.write(row);
      if (acknowledged) spool.ack(acknowledged);
      assert.equal(spool.failed, true);
      assert.equal(spool.count, 1);
      assert.equal(entry.committed === true, !!acknowledged);
    } finally {
      fault.mock.restore();
      syncBuiltinESMExports();
    }
    spool.recover();
    assert.equal(spool.failed, false);
    const recovered = new Spool(opts);
    assert.deepEqual(recovered.entries.map(e => e.row), acknowledged ? [] : [row]);
    if (!acknowledged) spool.ack(entry);
    assert.equal(spool.bytes, 0);
    assert.deepEqual(fs.readdirSync(dir), []);
    fs.rmdirSync(dir);
  });
}

test("a failed directory fsync retries publication without a second file", t => {
  const dir = fs.mkdtempSync(join(tmpdir(), "pag-dir-sync-"));
  const spool = new Spool({ dir, maxBytes: 1024, maxEntries: 1 });
  const sync = fs.fsyncSync;
  let calls = 0;
  const fault = t.mock.method(fs, "fsyncSync", (fd: number) => {
    if (++calls === 2) throw new Error("directory sync failed");
    sync(fd);
  });
  try {
    syncBuiltinESMExports();
    spool.write(row);
    assert.equal(spool.failed, true);
    assert.equal(fs.readdirSync(dir).length, 1);
  } finally { fault.mock.restore(); syncBuiltinESMExports(); }
  spool.recover();
  assert.equal(spool.failed, false);
  assert.equal(fs.readdirSync(dir).length, 1);
  assert.deepEqual(spool.entries[0].row, row);
  spool.ack(spool.entries[0]);
  fs.rmdirSync(dir);
});

test("RAM accounts for body bytes without retaining JSON escapes", () => {
  const capture = { ...row, res_body: "\0".repeat(50000) };
  const spool = new Spool({ maxBytes: 60000, maxEntries: 2 });
  assert.ok(Buffer.byteLength(JSON.stringify(capture)) > spool.maxBytes);
  const entry = spool.write(capture);
  assert.equal(entry.raw, undefined);
  assert.deepEqual(entry.row, capture);
  assert.equal(spool.bytes, spool.rowBytes(capture));
  assert.throws(() => spool.write(capture), /unreserved/);
  spool.ack(entry);
  assert.equal(spool.bytes, 0);
});
