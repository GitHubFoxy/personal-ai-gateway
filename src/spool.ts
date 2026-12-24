import { closeSync, lstatSync, fsyncSync, mkdirSync, openSync, readFileSync, readdirSync, renameSync, unlinkSync, writeSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { join } from "node:path";

export type SpoolRow = Record<string, string | number>;
export type SpoolEntry = { file: string; row: SpoolRow; bytes: number; needsCheck: boolean };

/** Private bounded append-per-row spool; durable before an entry becomes visible to the queue. */
export class Spool {
  readonly dir: string;
  readonly maxBytes: number;
  readonly maxEntries: number;
  readonly entries: SpoolEntry[] = [];
  bytes = 0;

  constructor(opts: { dir: string; maxBytes: number; maxEntries: number }) {
    this.dir = opts.dir;
    this.maxBytes = opts.maxBytes;
    this.maxEntries = opts.maxEntries;
    if (!Number.isSafeInteger(this.maxBytes) || this.maxBytes < 1) throw new Error("spool.maxBytes must be positive");
    if (!Number.isSafeInteger(this.maxEntries) || this.maxEntries < 1) throw new Error("spool.maxEntries must be positive");
    mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    const dir = lstatSync(this.dir);
    if (!dir.isDirectory() || (dir.mode & 0o077)) throw new Error("spool requires a private directory");
    const names = readdirSync(this.dir).sort();
    for (const name of names) {
      const full = join(this.dir, name);
      if (!name.startsWith("pending-") || !name.endsWith(".json")) continue;
      const stat = lstatSync(full);
      if (!stat.isFile() || stat.mode & 0o077) throw new Error("unsafe spool entry");
      const entry = this.entry(full, stat.size, true);
      this.entries.push(entry);
      this.bytes += entry.bytes;
    }
  }

  // Keep only metadata resident, including when a large backlog is replayed.
  private entry(file: string, bytes: number, needsCheck: boolean): SpoolEntry {
    return { file, bytes, needsCheck, get row() {
      let row: SpoolRow;
      try { row = JSON.parse(readFileSync(file, "utf8")); }
      catch { throw new Error("unreadable spool entry"); }
      if (!row || typeof row.id !== "string" || typeof row.ts !== "string") throw new Error("invalid spool entry");
      return row;
    } };
  }

  private syncDirectory(): void {
    const fd = openSync(this.dir, "r");
    try { fsyncSync(fd); } finally { closeSync(fd); }
  }

  get count(): number { return this.entries.length; }

  write(row: SpoolRow): SpoolEntry {
    const raw = Buffer.from(JSON.stringify(row), "utf8");
    const name = `pending-${Date.now()}-${randomUUID()}.json`;
    const file = join(this.dir, name);
    const tmp = join(this.dir, `.tmp-${randomUUID()}`);
    const fd = openSync(tmp, "wx", 0o600);
    try {
      let off = 0;
      while (off < raw.length) off += writeSync(fd, raw, off, raw.length - off);
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    renameSync(tmp, file);
    this.syncDirectory();
    const entry = this.entry(file, raw.length, false);
    this.entries.push(entry);
    this.bytes += raw.length;
    return entry;
  }

  ack(entry: SpoolEntry): void {
    try { unlinkSync(entry.file); } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
    }
    const idx = this.entries.indexOf(entry);
    if (idx < 0) return;
    this.entries.splice(idx, 1);
    this.bytes = Math.max(0, this.bytes - entry.bytes);
  }
}
