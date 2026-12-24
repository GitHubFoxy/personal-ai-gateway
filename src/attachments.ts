import { createHash } from "node:crypto";

export const DEFAULT_MIN_ATTACHMENT_BYTES = 4096;
export const DEFAULT_MAX_ATTACHMENTS = 512;
export const DEFAULT_MAX_MARKERS = 2048;
export const MARKER_DELIMITER = "\0";
const MARKER_RE = /^([0-9a-f]{64}):([0-9]+)$/;

export type Attachment = { hash: string; length: number; data: string };

export type EncodeOptions = {
  /** Minimum size of a base64 payload in bytes/characters. */
  minBytes?: number;
  /** Session id. Empty session ids are never deduplicated. */
  sessionId?: string;
  /** Truncated bodies are stored inline. */
  truncated?: boolean | number;
  maxAttachments?: number;
  maxMarkers?: number;
};

export type EncodeResult = {
  encoded: string;
  dedup: boolean;
  attachments: Attachment[];
};

export function attachmentHash(data: string): string {
  return createHash("sha256").update(data, "utf8").digest("hex");
}

function isBase64Char(c: number): boolean {
  return (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || (c >= 48 && c <= 57) || c === 43 || c === 47;
}

function decodeBase64Payload(data: string, minBytes: number): Buffer | null {
  if (data.length < minBytes || data.length < 4 || data.length % 4 !== 0) return null;
  const first = data.charCodeAt(0), last = data.charCodeAt(data.length - 1);
  if (!isBase64Char(first) || !(isBase64Char(last) || last === 61)) return null;
  const raw = Buffer.from(data, "base64");
  if (raw.toString("base64") !== data) return null;
  return raw;
}

/** Finds the end of a JSON string starting at quote q, handling escaped quotes. */
function closingQuote(body: string, q: number): number {
  const n = body.length;
  let dq = body.indexOf('"', q + 1);
  while (dq >= 0) {
    let k = dq - 1, slashes = 0;
    while (k > q && body.charCodeAt(k) === 92) { slashes++; k--; }
    if (slashes % 2 === 0) return dq;
    dq = body.indexOf('"', dq + 1);
  }
  return n;
}

/**
 * Lossless deduplication encoder for large base64 JSON strings in a request body.
 *
 * Only valid JSON, non-truncated bodies with a non-empty session id are touched.
 * A base64 payload is replaced by \0<hash>:<length>\0; the exact payload bytes
 * are returned in attachments and restored by pag.requests. Any unsupported or
 * malformed body is returned inline unchanged.
 */
export function encodeAttachmentBody(body: string, opts: EncodeOptions = {}): EncodeResult {
  const inline: EncodeResult = { encoded: body, dedup: false, attachments: [] };
  const minBytes = opts.minBytes ?? DEFAULT_MIN_ATTACHMENT_BYTES;
  const maxAttachments = opts.maxAttachments ?? DEFAULT_MAX_ATTACHMENTS;
  const maxMarkers = opts.maxMarkers ?? DEFAULT_MAX_MARKERS;
  if (!opts.sessionId || opts.truncated || !Number.isInteger(minBytes) || minBytes < 4) return inline;
  if (body.length < minBytes || body.includes(MARKER_DELIMITER)) return inline;

  type Found = { start: number; end: number; hash: string; length: number; data: string };
  const found: Found[] = [];
  let i = 0;
  const n = body.length;
  while (i < n) {
    const q = body.indexOf('"', i);
    if (q < 0) break;
    const j = closingQuote(body, q);
    if (j >= n) break;
    const contentLen = j - q - 1;
    if (contentLen >= minBytes) {
      const contentStart = q + 1;
      let payloadStart = -1;
      const head = body.slice(contentStart, Math.min(contentStart + 512, j)).toLowerCase();
      if (head.startsWith("data:")) {
        const idx = head.indexOf(";base64,");
        if (idx >= 0) {
          const p = contentStart + idx + 8;
          if (j - p >= minBytes) payloadStart = p;
        }
      } else if (isBase64Char(body.charCodeAt(contentStart)) && contentLen % 4 === 0) {
        payloadStart = contentStart;
      }
      if (payloadStart >= 0 && (j - payloadStart) % 4 === 0) {
        const data = body.slice(payloadStart, j);
        if (decodeBase64Payload(data, minBytes)) {
          const hash = createHash("sha256").update(data, "utf8").digest("hex");
          found.push({ start: payloadStart, end: j, hash, length: data.length, data });
          if (found.length > maxMarkers) return inline;
        }
      }
    }
    i = j + 1;
  }
  if (!found.length) return inline;

  // Invalid JSON (or a body with non-string/unsupported structure) stays inline.
  try { JSON.parse(body); } catch { return inline; }

  const unique = new Map<string, Attachment>();
  for (const f of found) {
    const key = `${f.hash}:${f.length}`;
    if (!unique.has(key)) {
      if (unique.size >= maxAttachments) return inline;
      unique.set(key, { hash: f.hash, length: f.length, data: f.data });
    }
  }

  const parts: string[] = [];
  let cursor = 0;
  for (const f of found) {
    parts.push(body.slice(cursor, f.start), `${MARKER_DELIMITER}${f.hash}:${f.length}${MARKER_DELIMITER}`);
    cursor = f.end;
  }
  parts.push(body.slice(cursor));
  return { encoded: parts.join(""), dedup: true, attachments: [...unique.values()] };
}

export function attachmentKey(hash: string, length: number): string {
  return `${hash}:${length}`;
}

/** Strict Node-side restoration used by verification and tests. */
export function restoreAttachmentBody(
  encoded: string,
  attachments: Iterable<Attachment>,
  opts: { verifyHash?: boolean } = {},
): string {
  if (!encoded.includes(MARKER_DELIMITER)) return encoded;
  const map = new Map<string, Attachment>();
  for (const a of attachments) map.set(attachmentKey(a.hash, a.length), a);
  const parts = encoded.split(MARKER_DELIMITER);
  if (parts.length % 2 === 0) throw new Error("corrupt attachment markers");
  const out: string[] = [];
  for (let i = 0; i < parts.length; i++) {
    const p = parts[i];
    if (i % 2 === 0) {
      out.push(p);
      continue;
    }
    const m = MARKER_RE.exec(p);
    if (!m) throw new Error("invalid attachment marker");
    const hash = m[1];
    const length = Number(m[2]);
    if (!Number.isSafeInteger(length)) throw new Error("invalid attachment marker length");
    const a = map.get(attachmentKey(hash, length));
    if (!a) throw new Error(`missing attachment ${hash}:${length}`);
    if (a.length !== length || a.data.length !== length) throw new Error("attachment length mismatch");
    if (opts.verifyHash !== false && attachmentHash(a.data) !== hash) throw new Error("attachment hash mismatch");
    out.push(a.data);
  }
  return out.join("");
}

/** Lists attachment references in an encoded body; throws on a malformed marker. */
export function attachmentMarkers(encoded: string): { hash: string; length: number }[] {
  if (!encoded.includes(MARKER_DELIMITER)) return [];
  const parts = encoded.split(MARKER_DELIMITER);
  if (parts.length % 2 === 0) throw new Error("corrupt attachment markers");
  const out: { hash: string; length: number }[] = [];
  for (let i = 1; i < parts.length; i += 2) {
    const m = MARKER_RE.exec(parts[i]);
    if (!m) throw new Error("invalid attachment marker");
    out.push({ hash: m[1], length: Number(m[2]) });
  }
  return out;
}
