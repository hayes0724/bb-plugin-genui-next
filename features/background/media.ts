// Server-side media helpers: magic-byte sniffing and the Range response for the
// /media route. The filename and the remote Content-Type never decide a type.
import type Database from "better-sqlite3";
import {
  MEDIA_ID_PATTERN,
  isMediaMime,
  kindOfMime,
  type MediaKind,
  type MediaMime,
} from "./model";

/** Bytes needed to tell every accepted type apart. */
export const SNIFF_BYTES = 16;

export interface SniffedMedia {
  mime: MediaMime;
  kind: MediaKind;
}

function startsWith(head: Uint8Array, offset: number, bytes: number[]) {
  return bytes.every((byte, index) => head[offset + index] === byte);
}

const ascii = (text: string) => [...text].map((char) => char.charCodeAt(0));

/** Decides the stored mime and kind from the first 16 bytes, or null. */
export function sniffMedia(head: Uint8Array): SniffedMedia | null {
  let mime: MediaMime | null = null;
  if (head.length >= 12 && startsWith(head, 4, ascii("ftyp")) &&
      ["isom", "iso2", "iso5", "iso6", "mp41", "mp42", "avc1", "dash", "M4V "].some((brand) => startsWith(head, 8, ascii(brand)))) mime = "video/mp4";
  else if (startsWith(head, 0, [0x1a, 0x45, 0xdf, 0xa3])) mime = "video/webm";
  else if (startsWith(head, 0, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))
    mime = "image/png";
  else if (startsWith(head, 0, [0xff, 0xd8, 0xff])) mime = "image/jpeg";
  else if (startsWith(head, 0, ascii("RIFF")) && startsWith(head, 8, ascii("WEBP")))
    mime = "image/webp";
  return mime === null ? null : { mime, kind: kindOfMime(mime) };
}

/**
 * A response to an open-ended range (`bytes=a-`, which is what Chromium's media
 * element sends first) is cut to this many bytes. A 206 may be shorter than the
 * request, and the element asks again for the rest, so a 64 MB file is never
 * copied into JavaScript by one request.
 */
export const OPEN_ENDED_RANGE_BYTES = 4 * 1024 * 1024;

export type RangeDecision =
  | { kind: "full" }
  | { kind: "partial"; start: number; end: number }
  | { kind: "unsatisfiable" };

/**
 * One `bytes=` range becomes a partial decision with inclusive offsets. A
 * multi-range request, another unit, or a malformed header is answered with
 * the full body, as RFC 9110 allows. A start past the end is unsatisfiable.
 */
export function parseRange(
  header: string | null | undefined,
  size: number,
): RangeDecision {
  if (header === null || header === undefined) return { kind: "full" };
  const match = /^bytes=(\d*)-(\d*)$/.exec(header.trim());
  if (match === null) return { kind: "full" };
  const [, first = "", last = ""] = match;
  if (first === "" && last === "") return { kind: "full" };

  if (first === "") {
    // Suffix range: the last `n` bytes.
    const count = Number(last);
    if (count === 0 || size === 0) return { kind: "unsatisfiable" };
    return { kind: "partial", start: Math.max(0, size - count), end: size - 1 };
  }

  const start = Number(first);
  if (start >= size) return { kind: "unsatisfiable" };
  if (last === "") {
    return {
      kind: "partial",
      start,
      end: Math.min(size - 1, start + OPEN_ENDED_RANGE_BYTES - 1),
    };
  }
  const end = Number(last);
  if (end < start) return { kind: "full" };
  return { kind: "partial", start, end: Math.min(size - 1, end) };
}

interface MediaRow {
  mime: string;
  size: number;
}

function baseHeaders(mime: string): Headers {
  return new Headers({
    "Content-Type": mime,
    "Accept-Ranges": "bytes",
    "Cache-Control": "private, max-age=31536000, immutable",
    "X-Content-Type-Options": "nosniff",
    "Content-Security-Policy": "default-src 'none'",
  });
}

function notFound(): Response {
  return new Response("Not found", {
    status: 404,
    headers: {
      "Content-Type": "text/plain; charset=utf-8",
      "X-Content-Type-Options": "nosniff",
      "Content-Security-Policy": "default-src 'none'",
    },
  });
}

/**
 * The answer to `GET` or `HEAD /background/media?id=<id>`. Bytes are sliced inside SQLite
 * (`substr` is 1-based and works on BLOBs), so a range request reads only its
 * own bytes.
 */
export function serveMedia(
  db: Database.Database,
  request: { id: string | undefined; method: string; range: string | null | undefined },
): Response {
  const { id } = request;
  if (id === undefined || !MEDIA_ID_PATTERN.test(id)) return notFound();
  const row = db
    .prepare("SELECT mime, size FROM background_media WHERE id = ?")
    .get(id) as MediaRow | undefined;
  if (row === undefined || !isMediaMime(row.mime)) return notFound();

  const headers = baseHeaders(row.mime);
  const head = request.method.toUpperCase() === "HEAD";
  const decision = parseRange(request.range, row.size);

  if (decision.kind === "unsatisfiable") {
    headers.set("Content-Range", `bytes */${row.size}`);
    return new Response(null, { status: 416, headers });
  }

  const start = decision.kind === "partial" ? decision.start : 0;
  const end = decision.kind === "partial" ? decision.end : row.size - 1;
  const length = end - start + 1;
  headers.set("Content-Length", String(length));
  if (decision.kind === "partial") {
    headers.set("Content-Range", `bytes ${start}-${end}/${row.size}`);
  }
  const status = decision.kind === "partial" ? 206 : 200;
  if (head) return new Response(null, { status, headers });

  // better-sqlite3 has no numbered (?1) placeholders; the arguments follow the
  // order of the `?` marks.
  const slice = db
    .prepare(
      "SELECT length(bytes) AS total, substr(bytes, ?, ?) AS chunk FROM background_media WHERE id = ?",
    )
    .get(start + 1, length, id) as
    | { total: number; chunk: Buffer | null }
    | undefined;
  if (slice === undefined || slice.chunk === null) return notFound();
  // A view over the same memory; better-sqlite3 buffers are never shared.
  const { chunk } = slice;
  const body = new Uint8Array(
    chunk.buffer as ArrayBuffer,
    chunk.byteOffset,
    chunk.byteLength,
  );
  return new Response(body, { status, headers });
}
