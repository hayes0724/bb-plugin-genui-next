// The person's font library: add a face by URL (or from bytes), dedupe before
// capacity, 24 unique files and 256 faces, validation of the face and the
// file, and removal. Real SQLite with the shipped migrations; the network is
// stubbed with the background's download stubs.
import Database from "better-sqlite3";
import { afterEach, describe, expect, it } from "vitest";
import { fetchStub, html, lookupStub, ok, redirect } from "../background/test-helpers";
import { assetIdentity } from "../contract/digest";
import { MIGRATIONS } from "../migrations";
import { expectFontInvariant } from "./fonts-invariant.fixture";
import { MAX_FONT_FACES, MAX_FONT_FILE_BYTES, MAX_FONT_FILES } from "./format";
import { FontError, addFontBytes, addFontFromUrl, removeFont } from "./library";
import { listFaces } from "./store";
import { otf, ttf, woff, woff2 } from "./test-helpers";

const opened: Database.Database[] = [];
afterEach(() => opened.splice(0).forEach((db) => db.close()));

function database(): Database.Database {
  const db = new Database(":memory:");
  opened.push(db);
  for (const statement of MIGRATIONS) db.exec(statement);
  return db;
}

let ids = 0;
const deps = () => ({ now: () => 1000, newId: () => (ids += 1).toString(16).padStart(24, "0") });
const face = (family = "Inter", weight: unknown = 400, style: unknown = "normal") => ({ family, weight, style });

async function reasonOf(run: () => unknown): Promise<string> {
  try {
    await run();
  } catch (error) {
    if (error instanceof FontError) return error.reason;
    throw error;
  }
  return "ok";
}

const count = (db: Database.Database, table: string) => db.prepare(`SELECT count(*) FROM ${table}`).pluck().get() as number;

describe("addFontBytes", () => {
  it("adds a face over a new file, with the canonical weight, and lists it", () => {
    const db = database();
    const bytes = woff2(600);
    const result = addFontBytes(db, { ...face("Inter", "100  900"), bytes, source: "url", sourceUrl: "https://example.com/i.woff2" }, deps());
    expect(result.outcome).toBe("added");
    expect(listFaces(db)).toEqual([
      {
        id: result.face.id,
        family: "Inter",
        weight: "100 900",
        style: "normal",
        content: assetIdentity(bytes),
        source: "url",
        sourceUrl: "https://example.com/i.woff2",
        origin: null,
        createdAt: 1000,
        format: "woff2",
        size: 600,
      },
    ]);
    expectFontInvariant(db);
  });

  it("answers the same face for the same declaration and bytes, and adds another family over the same file without a second file", () => {
    const db = database();
    const bytes = ttf(700);
    const first = addFontBytes(db, { ...face(), bytes, source: "url", sourceUrl: null }, deps());
    const again = addFontBytes(db, { ...face(), bytes, source: "url", sourceUrl: null }, deps());
    expect(again).toEqual({ outcome: "exists", face: first.face });
    expect(addFontBytes(db, { ...face("Inter Display"), bytes, source: "url", sourceUrl: null }, deps()).outcome).toBe("added");
    expect([count(db, "fonts_face"), count(db, "fonts_file")]).toEqual([2, 1]);
  });

  it("refuses a 25th unique file, writing nothing; reuses an existing face and file at capacity", async () => {
    const db = database();
    const stored = Array.from({ length: MAX_FONT_FILES }, (_, index) => woff2(200 + index, index));
    stored.forEach((bytes, index) => addFontBytes(db, { ...face(`F${index}`), bytes, source: "url", sourceUrl: null }, deps()));
    expect(await reasonOf(() => addFontBytes(db, { ...face("New"), bytes: woff2(999, 99), source: "url", sourceUrl: null }, deps()))).toBe(
      "full",
    );
    expect([count(db, "fonts_face"), count(db, "fonts_file")]).toEqual([MAX_FONT_FILES, MAX_FONT_FILES]);
    // The same declaration again: the existing face, at any count.
    expect(addFontBytes(db, { ...face("F3"), bytes: stored[3]!, source: "url", sourceUrl: null }, deps()).outcome).toBe("exists");
    // Another declaration over a stored file takes no file slot.
    expect(addFontBytes(db, { ...face("F3 Alt"), bytes: stored[3]!, source: "url", sourceUrl: null }, deps()).outcome).toBe("added");
    expect(count(db, "fonts_file")).toBe(MAX_FONT_FILES);
  });

  it("refuses a 257th face", async () => {
    const db = database();
    const bytes = woff(300);
    for (let index = 0; index < MAX_FONT_FACES; index += 1) {
      addFontBytes(db, { ...face(`F${index}`), bytes, source: "url", sourceUrl: null }, deps());
    }
    expect(await reasonOf(() => addFontBytes(db, { ...face("One more"), bytes, source: "url", sourceUrl: null }, deps()))).toBe("full");
    expect(count(db, "fonts_face")).toBe(MAX_FONT_FACES);
  });

  it.each([
    ["an empty family", face(""), "invalid_face"],
    ["a family with a quote", face('A"B'), "invalid_face"],
    ["a weight of 0", face("Inter", 0), "invalid_face"],
    ["a weight range upside down", face("Inter", "900 100"), "invalid_face"],
    ["a style that is not normal or italic", face("Inter", 400, "oblique"), "invalid_face"],
  ])("refuses %s", async (_label, input, reason) => {
    const db = database();
    expect(await reasonOf(() => addFontBytes(db, { ...input, bytes: woff2(100), source: "url", sourceUrl: null }, deps()))).toBe(reason);
    expect(count(db, "fonts_face")).toBe(0);
  });

  it("refuses bytes that are not a font, and a file over 8 MiB", async () => {
    const db = database();
    expect(await reasonOf(() => addFontBytes(db, { ...face(), bytes: html(), source: "url", sourceUrl: null }, deps()))).toBe("unsupported_type");
    expect(
      await reasonOf(() => addFontBytes(db, { ...face(), bytes: woff2(MAX_FONT_FILE_BYTES + 1), source: "url", sourceUrl: null }, deps())),
    ).toBe("too_large");
    expect(count(db, "fonts_file")).toBe(0);
  });
});

describe("addFontFromUrl", () => {
  const URL_A = "https://fonts.example.com/inter.woff2";

  it("downloads, checks and adds the face, asking for fonts", async () => {
    const db = database();
    const bytes = woff2(800);
    const fetch = fetchStub({ [URL_A]: () => ok(bytes, "application/octet-stream") });
    const result = await addFontFromUrl(db, { url: URL_A, ...face() }, { ...deps(), download: { fetch, lookup: lookupStub() } });
    expect(result).toMatchObject({ outcome: "added", face: { content: assetIdentity(bytes), source: "url", sourceUrl: URL_A, format: "woff2" } });
    const init = (fetch.mock.calls[0] as [URL, RequestInit])[1];
    expect(new Headers(init.headers).get("accept")).toMatch(/^font\/woff2/);
  });

  it("checks the face before any download", async () => {
    const db = database();
    const fetch = fetchStub({ [URL_A]: () => ok(woff2(800)) });
    expect(await reasonOf(() => addFontFromUrl(db, { url: URL_A, ...face("") }, { ...deps(), download: { fetch, lookup: lookupStub() } }))).toBe(
      "invalid_face",
    );
    expect(fetch).not.toHaveBeenCalled();
  });

  it.each([
    ["a page that is not a font", { [URL_A]: () => ok(html()) }, {}, "unsupported_type"],
    ["a declared length over 8 MiB", { [URL_A]: () => new Response("x", { headers: { "content-length": String(MAX_FONT_FILE_BYTES + 1) } }) }, {}, "too_large"],
    ["a private host", { [URL_A]: () => ok(woff2()) }, { "fonts.example.com": ["10.0.0.5"] }, "blocked_host"],
    ["a redirect to a private host", { [URL_A]: () => redirect("http://internal.example/x.woff2") }, { "internal.example": ["127.0.0.1"] }, "blocked_host"],
    ["a server error", { [URL_A]: () => new Response("no", { status: 500 }) }, {}, "fetch_failed"],
  ])("refuses %s", async (_label, routes, lookup, reason) => {
    const db = database();
    const fetch = fetchStub(routes);
    expect(
      await reasonOf(() => addFontFromUrl(db, { url: URL_A, ...face() }, { ...deps(), download: { fetch, lookup: lookupStub(lookup) } })),
    ).toBe(reason);
    expect(count(db, "fonts_file")).toBe(0);
  });

  it("refuses a URL that is not http(s)", async () => {
    const db = database();
    expect(await reasonOf(() => addFontFromUrl(db, { url: "file:///etc/fonts/a.ttf", ...face() }, { ...deps(), download: { fetch: fetchStub({}) } }))).toBe(
      "invalid_url",
    );
  });
});

describe("removeFont", () => {
  it("removes a face, frees its file when no other face holds it, and answers not_found for an unknown id", async () => {
    const db = database();
    const a = addFontBytes(db, { ...face("A"), bytes: otf(500), source: "url", sourceUrl: null }, deps());
    const b = addFontBytes(db, { ...face("B"), bytes: otf(500), source: "url", sourceUrl: null }, deps());
    removeFont(db, a.face.id);
    expect(count(db, "fonts_file")).toBe(1);
    removeFont(db, b.face.id);
    expect(count(db, "fonts_file")).toBe(0);
    expect(await reasonOf(() => removeFont(db, b.face.id))).toBe("not_found");
  });
});
