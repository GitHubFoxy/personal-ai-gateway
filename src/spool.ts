import { closeSync, lstatSync, fsyncSync, mkdirSync, openSync, readFileSync, readdirSync, renameSync, unlinkSync, writeSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { join } from "node:path";

export type SpoolRow = Record<string, string | number>;
export type SpoolEntry = {
  file: string;
  readonly row: SpoolRow;
  bytes: number;
  needsCheck: boolean;
  raw?: Buffer;
  committed?: boolean;
  published?: boolean;
};

function remove(file: string): void {
  try { unlinkSync(file); } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
  }
}

/** Reservations cover both the pending files and the emergency RAM copies. */
export class Spool {
  readonly dir?: string;
  readonly maxBytes: number;
  readonly maxEntries: number;
  readonly entries: SpoolEntry[] = [];
  private identity = "";
  private orphan?: string;
  bytes = 0;
  failed = false;

  constructor(opts: { dir?: string; maxBytes: number; maxEntries: number }) {
    this.dir = opts.dir;
    this.maxBytes = opts.maxBytes;
    this.maxEntries = opts.maxEntries;
    if (!Number.isSafeInteger(this.maxBytes) || this.maxBytes < 1) throw new Error("spool.maxBytes must be positive");
    if (!Number.isSafeInteger(this.maxEntries) || this.maxEntries < 1) throw new Error("spool.maxEntries must be positive");
    if (!this.dir) return;
    mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    this.identity = this.directoryId();
    for (const name of readdirSync(this.dir).sort()) {
      const file = join(this.dir, name);
      if (/^\.tmp-[a-f0-9-]{36}$/.test(name)) { remove(file); continue; }
      if (!name.startsWith("pending-") || !name.endsWith(".json")) continue;
      const stat = lstatSync(file);
      if (!stat.isFile() || stat.mode & 0o077) throw new Error("unsafe spool entry");
      this.entries.push(this.entry(file, stat.size));
      this.bytes += stat.size;
    }
  }

  private directoryId(): string {
    const stat = lstatSync(this.dir!);
    if (!stat.isDirectory() || (stat.mode & 0o077)) throw new Error("spool requires a private directory");
    return stat.dev + ":" + stat.ino;
  }

  private checkDirectory(): void {
    if (this.directoryId() !== this.identity) throw new Error("spool directory changed");
  }

  private entry(file: string, bytes: number, raw?: Buffer): SpoolEntry {
    const spool = this;
    return { file, bytes, raw, needsCheck: !raw, published: !raw, get row() {
      try {
        const row = JSON.parse((this.raw ?? readFileSync(file)).toString("utf8"));
        if (typeof row?.id !== "string" || typeof row.ts !== "string") throw new Error();
        return row;
      } catch {
        spool.failed = true;
        throw new Error("unreadable spool entry");
      }
    } };
  }

  private syncDirectory(): void {
    const fd = openSync(this.dir!, "r");
    try { fsyncSync(fd); } finally { closeSync(fd); }
  }

  private publish(entry: SpoolEntry): void {
    this.checkDirectory();
    if (!entry.published) {
      const raw = entry.raw!;
      const tmp = join(this.dir!, `.tmp-${randomUUID()}`);
      const fd = openSync(tmp, "wx", 0o600);
      this.orphan = tmp;
      try {
        let off = 0;
        while (off < raw.length) {
          const n = writeSync(fd, raw, off, raw.length - off);
          if (!n) throw new Error("short spool write");
          off += n;
        }
        fsyncSync(fd);
      } finally { closeSync(fd); }
      renameSync(tmp, entry.file);
      this.orphan = undefined;
      entry.published = true;
    }
    this.syncDirectory();
    entry.raw = undefined;
  }

  get count(): number { return this.entries.length; }

  // RAM entries retain the original strings. JSON escaping is transient at INSERT.
  rowBytes(row: SpoolRow): number {
    if (this.dir) return Buffer.byteLength(JSON.stringify(row));
    const { req_body = "", res_body = "", ...metadata } = row;
    return Buffer.byteLength(JSON.stringify(metadata)) + Buffer.byteLength(String(req_body)) + Buffer.byteLength(String(res_body));
  }

  write(row: SpoolRow): SpoolEntry {
    const raw = this.dir ? Buffer.from(JSON.stringify(row)) : undefined;
    const bytes = raw?.length ?? this.rowBytes(row);
    if (this.bytes + bytes > this.maxBytes || this.count >= this.maxEntries) throw new Error("unreserved spool entry");
    const file = this.dir ? join(this.dir, `pending-${Date.now()}-${randomUUID()}.json`) : "";
    const entry: SpoolEntry = raw ? this.entry(file, bytes, raw)
      : { file, bytes, row: { ...row }, needsCheck: false };
    this.entries.push(entry);
    this.bytes += bytes;
    if (this.dir && !this.failed) {
      try { this.publish(entry); } catch { this.failed = true; }
    }
    return entry;
  }

  private forget(entry: SpoolEntry): void {
    if (entry.published) {
      this.checkDirectory();
      remove(entry.file);
      this.syncDirectory();
    }
    const idx = this.entries.indexOf(entry);
    if (idx >= 0) {
      this.entries.splice(idx, 1);
      this.bytes -= entry.bytes;
    }
  }

  ack(entry: SpoolEntry): void {
    entry.committed = true;
    try { this.forget(entry); } catch { this.failed = true; }
  }

  // Never send an acknowledged row again just because unlink/fsync failed.
  recover(): void {
    if (!this.dir || !this.failed) return;
    try {
      this.checkDirectory();
      if (this.orphan) { remove(this.orphan); this.orphan = undefined; }
      for (const entry of [...this.entries]) {
        if (entry.committed) this.forget(entry);
        else if (entry.raw) this.publish(entry);
        else void entry.row;
      }
      // A direct DB ACK can empty the RAM reserve before the disk recovers.
      const probe = join(this.dir, `.tmp-${randomUUID()}`);
      const fd = openSync(probe, "wx", 0o600);
      this.orphan = probe;
      try { fsyncSync(fd); } finally { closeSync(fd); }
      remove(probe);
      this.orphan = undefined;
      this.syncDirectory();
      this.failed = false;
    } catch { this.failed = true; }
  }
}
