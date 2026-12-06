// The font file route: a library file by content address, whole, with its
// type, length, a strong ETag and immutable caching; 304 on a matching
// If-None-Match (weak tags, lists and *); 404 for staged-only, unknown and
// malformed addresses; a Range header answered with the full file.
import Database from "better-sqlite3";
import { afterEach, describe, expect, it } from "vitest";
import { assetIdentity } from "../contract/digest";
import { MIGRATIONS } from "../migrations";
import { checkFontFile } from "./format";
import { addFontBytes } from "./library";
import { serveFont } from "./route";
import { writeFonts, type ContentAddress } from "./store";
import { otf, ttf, woff, woff2 } from "./test-helpers";

const opened: Database.Database[] = [];
afterEach(() => opened.splice(0).forEach((db) => db.close()));

function database(): Database.Database {
  const db = new Database(":memory:");
  opened.push(db);
  for (const statement of MIGRATIONS) db.exec(statement);
  return db;
}

function library(bytes: Buffer) {
  const db = database();
  addFontBytes(db, { family: "Inter", weight: 400, style: "normal", bytes, source: "url", sourceUrl: null });
  return { db, content: assetIdentity(bytes) as ContentAddress };
}

const get = (db: Database.Database, content: string | undefined, headers: Record<string, string> = {}, method = "GET") =>
  serveFont(db, { content, method, ifNoneMatch: headers["if-none-match"] ?? null });

describe("serveFont", () => {
  it.each([
    ["woff2", woff2(900), "font/woff2"],
    ["woff", woff(700), "font/woff"],
    ["ttf", ttf(600), "font/ttf"],
    ["otf", otf(500), "font/otf"],
  ])("returns exactly the stored %s bytes with its type, length, tag and caching", async (_format, bytes, type) => {
    const { db, content } = library(bytes);
    const response = get(db, content);
    expect(response.status).toBe(200);
    expect(Object.fromEntries(response.headers)).toEqual({
      "content-type": type,
      "content-length": String(bytes.length),
      etag: `"${content}"`,
      "cache-control": "private, max-age=31536000, immutable",
      "x-content-type-options": "nosniff",
    });
    expect(Buffer.from(await response.arrayBuffer()).equals(bytes)).toBe(true);
  });

  it("answers HEAD with the same headers and no body", async () => {
    const { db, content } = library(woff2(900));
    const response = get(db, content, {}, "HEAD");
    expect(response.status).toBe(200);
    expect(response.headers.get("content-length")).toBe("900");
    expect(response.body).toBeNull();
  });

  it.each([
    ["its own tag", (content: string) => `"${content}"`],
    ["a weak form of it", (content: string) => `W/"${content}"`],
    ["a list that holds it", (content: string) => `"sha256:${"0".repeat(64)}", W/"${content}" , "x"`],
    ["*", () => "*"],
  ])("answers 304 with the tag and caching, and no body, for If-None-Match: %s", async (_label, tag) => {
    const { db, content } = library(woff2(900));
    const response = get(db, content, { "if-none-match": tag(content) });
    expect(response.status).toBe(304);
    expect(response.headers.get("etag")).toBe(`"${content}"`);
    expect(response.headers.get("cache-control")).toBe("private, max-age=31536000, immutable");
    expect(response.body).toBeNull();
  });

  it("answers 200 for an If-None-Match that does not hold its tag", () => {
    const { db, content } = library(woff2(900));
    expect(get(db, content, { "if-none-match": `"sha256:${"0".repeat(64)}", W/"other"` }).status).toBe(200);
  });

  it("serves nothing a face does not hold: a staged-only file, an unknown and a malformed address are 404 without font headers", () => {
    const db = database();
    const staged = woff2(900);
    const check = checkFontFile(staged);
    if (!check.ok) throw new Error(check.message);
    const content = assetIdentity(staged) as ContentAddress;
    writeFonts(db, (f) =>
      f.upsertStage({ key: "K", content, format: check.format, size: staged.length, generation: 1, stagedAt: 1 }, { bytes: staged }),
    );
    for (const address of [content, `sha256:${"0".repeat(64)}`, "sha256:XYZ", `sha256:${"A".repeat(64)}`, "../etc/passwd", "", undefined]) {
      const response = get(db, address);
      expect(response.status, String(address)).toBe(404);
      expect(response.headers.get("etag")).toBeNull();
      expect(response.headers.get("cache-control")).toBeNull();
    }
  });

  it("refuses other methods with 405", () => {
    const { db, content } = library(woff2(900));
    expect(get(db, content, {}, "POST").status).toBe(405);
  });
});
