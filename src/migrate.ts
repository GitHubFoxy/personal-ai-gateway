#!/usr/bin/env node
import { readFileSync } from "node:fs";
import { ClickHouseClient, Migrator } from "./migration.ts";
import type { AttachmentSettings } from "./storage.ts";

type FrontConfig = {
  clickhouse: { url: string; user: string; passFile: string; readUser?: string; readPassFile?: string; timeoutMs?: number };
  attachments?: AttachmentSettings;
};
type Args = { cmd: string; config: string; apply: boolean; writersFenced: boolean; expectUrl: string; batch?: number; lookback?: number; drainMs?: number };

function usage(): never {
  console.error("usage: node src/migrate.ts <prepare|backfill|verify|preflight|switch|rollback|status> --config <file> [--apply --expect-url <url>] [--writers-fenced] [--batch N] [--lookback-ms N]");
  process.exit(2);
}

function parseArgs(argv: string[]): Args {
  const [cmd, ...rest] = argv;
  if (!cmd) usage();
  let config = "", apply = false, writersFenced = false, expectUrl = "", batch: number | undefined, lookback: number | undefined, drainMs: number | undefined;
  for (let i = 0; i < rest.length; i++) {
    const a = rest[i];
    if (a === "--config") config = rest[++i] ?? "";
    else if (a === "--writers-fenced") writersFenced = true;
    else if (a === "--apply") apply = true;
    else if (a === "--expect-url") expectUrl = rest[++i] ?? "";
    else if (a === "--batch") batch = Number(rest[++i]);
    else if (a === "--lookback-ms") lookback = Number(rest[++i]);
    else if (a === "--drain-ms") drainMs = Number(rest[++i]);
    else usage();
  }
  if (!config) usage();
  if (batch !== undefined && (!Number.isInteger(batch) || batch < 1 || batch > 1000)) usage();
  if (lookback !== undefined && (!Number.isFinite(lookback) || lookback < 0)) usage();
  if (drainMs !== undefined && (!Number.isFinite(drainMs) || drainMs < 0)) usage();
  return { cmd, config, apply, writersFenced, expectUrl, batch, lookback, drainMs };
}

function normUrl(u: string): string {
  return u.replace(/\/+$/, "");
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  const cfg = JSON.parse(readFileSync(args.config, "utf8")) as FrontConfig;
  const url = cfg.clickhouse.url;
  const password = readFileSync(cfg.clickhouse.passFile, "utf8").trim();
  const ch = new ClickHouseClient({ url, user: cfg.clickhouse.user, password, timeoutMs: cfg.clickhouse.timeoutMs });
  const settings = cfg.attachments ?? {};
  const migrator = new Migrator({ ch, settings });
  const mutating = args.cmd === "prepare" || args.cmd === "backfill" || args.cmd === "switch" || args.cmd === "rollback" || args.cmd === "verify";
  if (mutating && (!args.apply || !args.expectUrl || normUrl(args.expectUrl) !== normUrl(url))) {
    throw new Error("mutating commands require --apply and --expect-url matching clickhouse.url");
  }
  if (args.cmd !== "prepare" && args.cmd !== "backfill" && args.cmd !== "verify" && args.cmd !== "switch" && args.cmd !== "rollback" && args.cmd !== "preflight" && args.cmd !== "status") usage();
  // Check target responds before any write.
  const identity = await ch.query("SELECT currentDatabase(), version() FORMAT TabSeparated");
  console.error(`target ${url}: ${identity.trim()}`);
  const needsFence = ["switch", "rollback", "preflight"].includes(args.cmd);
  const visibilityWitness = needsFence && cfg.clickhouse.readUser && cfg.clickhouse.readPassFile
    ? new ClickHouseClient({ url, user: cfg.clickhouse.readUser, password: readFileSync(cfg.clickhouse.readPassFile, "utf8").trim() })
    : undefined;
  const opts = { ch, settings, visibilityWitness, writersFenced: args.writersFenced, batchRows: args.batch, lookbackMs: args.lookback, drainMs: args.drainMs, log: (s: string) => console.error(s) };
  if (args.cmd === "preflight") {
    await migrator.preflight(opts);
    console.log(JSON.stringify({ ok: true, command: "preflight" }));
  } else if (args.cmd === "prepare") {
    await migrator.prepare(opts);
    console.log(JSON.stringify({ ok: true, command: "prepare", names: migrator.names }));
  } else if (args.cmd === "backfill") {
    const r = await migrator.backfill(opts);
    console.log(JSON.stringify({ ok: true, command: "backfill", ...r }));
  } else if (args.cmd === "verify") {
    const r = await migrator.verify({ ...opts, updateState: args.apply });
    console.log(JSON.stringify({ ...r, command: "verify", ok: r.ok }));
    if (!r.ok) process.exit(1);
  } else if (args.cmd === "switch") {
    const r = await migrator.switch(opts);
    console.log(JSON.stringify({ ok: true, command: "switch", backup: r.backup, verify: r.verify, post: r.post }));
  } else if (args.cmd === "rollback") {
    const r = await migrator.rollback(opts);
    console.log(JSON.stringify({ ok: true, command: "rollback", ...r }));
  } else {
    const state = await migrator.getState();
    console.log(JSON.stringify({ ok: true, command: "status", state, names: migrator.names, sourceEngine: await migrator.tableEngine(migrator.names.source) }));
  }
}

main().catch(e => {
  console.error("error:", (e as Error).message);
  process.exit(1);
});
