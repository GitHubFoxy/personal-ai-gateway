import assert from "node:assert/strict";
import test from "node:test";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { ClickHouseClient, Migrator } from "../src/migration.ts";
import { createDictionarySql } from "../src/storage.ts";

test("ClickHouse error redacts the configured password and URLs never contain passwords", async () => {
  const secret = "synthetic-password-leak-marker";
  const server = http.createServer((req, res) => {
    res.writeHead(500).end(`echo ${req.headers["x-clickhouse-key"]}; body ${secret}`);
  });
  await new Promise<void>(r => server.listen(0, "127.0.0.1", r));
  try {
    const ch = new ClickHouseClient({ url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, user: "u", password: secret });
    assert.throws(() => new ClickHouseClient({ url: "http://localhost/?password=" + secret, user: "u", password: secret }), (e: Error) => !e.message.includes(secret));
    await assert.rejects(ch.insertTSV("t", ["a"], [{ a: 1 }]), (e: Error) => !e.message.includes(secret));
    await assert.rejects(ch.query("SELECT 1"), (e: Error) => !e.message.includes(secret) && e.message.includes("[redacted]"));
    await assert.rejects(ch.queryTSVAll("SELECT 1"), (e: Error) => !e.message.includes(secret));
    await assert.rejects(ch.insert("t", ["a"], [{ a: 1 }]), (e: Error) => !e.message.includes(secret));
  } finally { await new Promise<void>(r => server.close(() => r())); }
});

test("dictionary DDL contains no password and requires a named collection", () => {
  assert.throws(() => createDictionarySql("pag.d", "pag.attachments", { collection: "" }), /dictionarySourceCollection/);
  const sql = createDictionarySql("pag.d", "pag.attachments", { collection: "pag_reader" });
  assert.ok(sql.includes("NAME pag_reader"));
  assert.ok(!/password/i.test(sql));
  assert.ok(!sql.includes("stand"));
  assert.ok(sql.includes("CREATE OR REPLACE DICTIONARY"));
});

test("migration state normalizes Int64 timestamps from strings without RangeError", async () => {
  class StubClient extends ClickHouseClient {
    inserted: Record<string, unknown>[] = [];
    override async queryTSVAll(sql: string): Promise<string[][]> {
      if (sql.includes("FROM pag.request_dedup_state")) return [["verified", "1798100347210", "bbbedbbc-4208-41f4-9c1b-8bf5aef8fb55", "{}"]];
      return [];
    }
    override async insert(_table: string, _columns: readonly string[], rows: Record<string, unknown>[]): Promise<void> {
      this.inserted.push(...rows);
    }
  }
  const ch = new StubClient({ url: "http://127.0.0.1:1", user: "u", password: "p" });
  const mig = new Migrator({ ch });
  const st = await mig.getState();
  assert.equal(st?.last_ms, 1798100347210);
  assert.equal(typeof st?.last_ms, "number");
  await mig.setState("verified", st!.last_ms, st!.last_id, "{}");
  assert.equal(ch.inserted.length, 1);
  assert.equal(ch.inserted[0].last_ts, "2026-12-24 08:19:07.210");
  assert.ok(!String(ch.inserted[0].last_ts).includes("RangeError"));
});

test("migration state rejects invalid Int64 timestamps explicitly", async () => {
  class StubClient extends ClickHouseClient {
    override async queryTSVAll(): Promise<string[][]> {
      return [["verified", "not-a-number", "bbbedbbc-4208-41f4-9c1b-8bf5aef8fb55", "{}"]];
    }
  }
  const mig = new Migrator({ ch: new StubClient({ url: "http://127.0.0.1:1", user: "u", password: "p" }) });
  await assert.rejects(mig.getState(), /invalid last_ms/);
});

test("preflight rejects incomplete visibility even if privilege checks return success", async () => {
  class BlindClient extends ClickHouseClient {
    override async query(sql: string) {
      if (sql.startsWith("CHECK GRANT")) return "1\n";
      if (sql.includes("FROM system.processes")) return "0\n";
      throw new Error("unexpected SQL");
    }
  }
  class Reader extends ClickHouseClient {
    override async query() { return "0\n"; }
  }
  const cfg = { url: "http://127.0.0.1:1", user: "migration", password: "" };
  const ch = new BlindClient(cfg);
  const witness = new Reader({ ...cfg, user: "reader" });
  await assert.rejects(new Migrator({ ch }).preflight({ ch, writersFenced: true, visibilityWitness: witness }),
    /cross-user process visibility/);
});
