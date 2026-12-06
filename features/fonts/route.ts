// GET and HEAD /fonts/file?content=sha256:<hex>: a font file the library
// holds, by content address. Server only.
//
// The address is the cache key, so the file is cached for a year as
// immutable, with its address as a strong ETag; If-None-Match is compared
// weakly, as RFC 9110 requires, and may be a list or *. A file only a staged
// import holds is never served, so a superseded import cannot be fetched.
// A Range header is ignored: a full 200 is a valid answer, and browsers do not
// range-request web fonts.
import type Database from "better-sqlite3";
import { CONTENT_ADDRESS } from "../background/content";
import { FONT_MIME } from "./format";
import { servedFile } from "./store";

const CACHE_CONTROL = "private, max-age=31536000, immutable";

const notFound = () => new Response("Not found", { status: 404, headers: { "content-type": "text/plain; charset=utf-8" } });

/** Whether an If-None-Match header names `tag` (weak comparison), or is `*`. */
function matches(header: string, tag: string): boolean {
  return header.split(",").some((entry) => {
    const candidate = entry.trim();
    return candidate === "*" || candidate.replace(/^W\//, "") === tag;
  });
}

export function serveFont(
  db: Database.Database,
  request: { content: string | undefined; method: string; ifNoneMatch: string | null },
): Response {
  if (request.method !== "GET" && request.method !== "HEAD") {
    return new Response("Method not allowed", { status: 405, headers: { allow: "GET, HEAD" } });
  }
  const content = request.content;
  if (content === undefined || !CONTENT_ADDRESS.test(content)) return notFound();
  const file = servedFile(db, content);
  if (file === undefined) return notFound();
  const tag = `"${content}"`;
  if (request.ifNoneMatch !== null && matches(request.ifNoneMatch, tag)) {
    return new Response(null, { status: 304, headers: { etag: tag, "cache-control": CACHE_CONTROL } });
  }
  const headers = {
    "content-type": FONT_MIME[file.format],
    "content-length": String(file.size),
    etag: tag,
    "cache-control": CACHE_CONTROL,
    "x-content-type-options": "nosniff",
  };
  return new Response(request.method === "HEAD" ? null : new Uint8Array(file.bytes), { status: 200, headers });
}
