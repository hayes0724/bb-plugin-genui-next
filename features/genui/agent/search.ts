// `genui_catalog` search: a ranked, paged list over the lookup pool. Server
// only, and stateless: a cursor carries its query, offset and page size, and
// the list key it was made for.
//
// - Matching is case-insensitive: every word of the query must occur in the
//   alias, the ID, a tag or the purpose. An empty query lists all.
// - Order: an exact alias or ID first, then an alias prefix, then a tag
//   match, then the rest; ties by alias in code point order.
// - The list key hashes everything search reads over the whole pool, so a
//   cursor made before any change to it is refused `stale-cursor` rather
//   than mixing two orders.
// - A page reserves its header and its `next:` line, cuts each row to
//   ROW_MAX bytes, and ends early on a whole row to stay within
//   TOOL_TEXT_MAX. It always shows at least one row.
import { createHash } from "node:crypto";
import type { AgentContext } from "./context";
import type { PoolEntry } from "./pool";
import { answer, bytesOf, cutBytes, cutChars, oneLine, refusal, ROW_MAX, TOOL_TEXT_MAX, type ToolAnswer } from "./text";

export const QUERY_MAX = 200;
export const CURSOR_MAX = 2_048;
export const LIMIT_MAX = 25;
export const LIMIT_DEFAULT = 10;
const PURPOSE_CHARS = 160;

export interface Match {
  entry: PoolEntry;
  rank: number;
  tags: string[];
}

const compareCodePoints = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

/** The list key: everything search reads, over the whole pool. */
export function listKeyOf(pool: readonly PoolEntry[]): string {
  const rows = pool
    .map((e) => [e.alias, e.id, e.kind, e.reason ?? null, e.descriptor.tags, e.descriptor.purpose] as const)
    .sort((a, b) => compareCodePoints(a[0], b[0]));
  return createHash("sha256").update(JSON.stringify(rows)).digest("hex").slice(0, 16);
}

/** Every entry matching `query`, in page order. */
export function search(pool: readonly PoolEntry[], query: string): Match[] {
  const q = query.trim().toLowerCase();
  const words = q.split(/\s+/u).filter(Boolean);
  const matches: Match[] = [];
  for (const entry of pool) {
    const alias = entry.alias.toLowerCase();
    const id = entry.id.toLowerCase();
    const tags = entry.descriptor.tags.map((tag) => tag.toLowerCase());
    const purpose = entry.descriptor.purpose.toLowerCase();
    const found = (word: string) => alias.includes(word) || id.includes(word) || purpose.includes(word) || tags.some((tag) => tag.includes(word));
    if (!words.every(found)) continue;
    const matchedTags = entry.descriptor.tags.filter((tag) => words.some((word) => tag.toLowerCase().includes(word)));
    const rank = q === "" ? 3 : alias === q || id === q ? 0 : alias.startsWith(q) ? 1 : matchedTags.length > 0 ? 2 : 3;
    matches.push({ entry, rank, tags: matchedTags });
  }
  return matches.sort((a, b) => a.rank - b.rank || compareCodePoints(a.entry.alias, b.entry.alias));
}

/** One row, at most ROW_MAX bytes: the purpose is cut first. */
export function rowOf({ entry, tags }: Match): string {
  const head = `${entry.alias} (${entry.id})${entry.kind === "stand-in" ? ` [unavailable: ${entry.reason}]` : ""}: `;
  const tail = tags.length > 0 ? ` [tags: ${tags.join(", ")}]` : "";
  const purpose = cutChars(oneLine(entry.descriptor.purpose), PURPOSE_CHARS);
  const room = ROW_MAX - bytesOf(head) - bytesOf(tail);
  if (room >= 4) return `${head}${cutBytes(purpose, room)}${tail}`;
  return cutBytes(`${head}${purpose}${tail}`, ROW_MAX);
}

export interface Cursor {
  k: string;
  q: string;
  o: number;
  n: number;
}

export const encodeCursor = (cursor: Cursor): string => Buffer.from(JSON.stringify({ k: cursor.k, q: cursor.q, o: cursor.o, n: cursor.n }), "utf8").toString("base64url");

/** The cursor, or null when it is not one this tool wrote (beyond its key and offset bound). */
export function decodeCursor(text: string): Cursor | null {
  if (!/^[A-Za-z0-9_-]+$/.test(text)) return null;
  const bytes = Buffer.from(text, "base64url");
  if (bytes.toString("base64url") !== text) return null;
  let value: unknown;
  try {
    value = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
  } catch {
    return null;
  }
  if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
  const keys = Object.keys(value);
  if (keys.length !== 4 || !["k", "q", "o", "n"].every((key) => keys.includes(key))) return null;
  const { k, q, o, n } = value as Record<string, unknown>;
  if (typeof k !== "string" || typeof q !== "string" || q.length > QUERY_MAX) return null;
  if (typeof n !== "number" || !Number.isInteger(n) || n < 1 || n > LIMIT_MAX) return null;
  if (typeof o !== "number" || !Number.isInteger(o) || o < 1) return null;
  return { k, q, o, n };
}

export interface SearchParams {
  query?: string;
  cursor?: string;
  limit?: number;
}

const header = (rev: string, total: number, from: number, to: number) =>
  `ok ${rev}\n${total} match${total === 1 ? "" : "es"}${total === 0 ? "." : `, showing ${from}-${to}:`}`;

/** What `genui_catalog` answers for a search or a cursor. */
export function searchAnswer(context: AgentContext, pool: readonly PoolEntry[], params: SearchParams): ToolAnswer {
  const listKey = listKeyOf(pool);
  let query = params.query ?? "";
  let offset = 0;
  let limit = params.limit ?? LIMIT_DEFAULT;
  if (params.cursor !== undefined) {
    const cursor = decodeCursor(params.cursor);
    if (cursor === null) return refusal("bad-cursor\nThe cursor is not one this tool wrote. Search again.");
    if (params.query !== undefined && params.query !== cursor.q) return refusal("bad-cursor\nThe query differs from the cursor's. Send the cursor alone, or search again.");
    if (cursor.k !== listKey) return refusal(`stale-cursor ${context.rev}\nThe component list changed since this cursor was made. Search again.`);
    query = cursor.q;
    offset = cursor.o;
    limit = params.limit ?? cursor.n;
  }
  const matches = search(pool, query);
  if (params.cursor !== undefined && offset >= matches.length) return refusal("bad-cursor\nThe cursor points past the results. Search again.");

  const notes = context.status.length > 0 ? `\nFences cannot render right now (${context.status.map((issue) => issue.code).join(", ")}).` : "";
  const total = matches.length;
  // Reserved first: the header at its longest, the notes, and the `next:` line at its longest.
  const longestNext = `next: ${encodeCursor({ k: listKey, q: query, o: total, n: limit })}`;
  let budget = TOOL_TEXT_MAX - bytesOf(header(context.rev, total, total, total)) - bytesOf(notes) - 1 - bytesOf(longestNext);
  const rows: string[] = [];
  for (let i = offset; i < total && rows.length < limit; i++) {
    const row = rowOf(matches[i]!);
    const size = bytesOf(row) + 1;
    if (rows.length > 0 && size > budget) break;
    rows.push(row);
    budget -= size;
  }
  const end = offset + rows.length;
  const next = end < total ? `next: ${encodeCursor({ k: listKey, q: query, o: end, n: limit })}` : "end";
  const lines = [header(context.rev, total, offset + 1, end) + notes, ...rows, next];
  return answer(lines.join("\n"));
}
