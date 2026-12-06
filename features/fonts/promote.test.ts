// Promoting staged fonts into the library inside a publish: reused before
// missing before full (at any count), a face over the staged file with no bytes copied, the
// stage holds released, and the 24-file and 256-face caps.
import Database from "better-sqlite3";
import { afterEach, describe, expect, it } from "vitest";
import { assetIdentity } from "../contract/digest";
import { MIGRATIONS } from "../migrations";
import { expectFontInvariant } from "./fonts-invariant.fixture";
import { MAX_FONT_FACES, MAX_FONT_FILES, checkFontFile } from "./format";
import { addFontBytes } from "./library";
import { promoteFonts, type FontRef } from "./promote";
import { listFaces, writeFonts, type ContentAddress } from "./store";
import { woff, woff2 } from "./test-helpers";

const opened: Database.Database[] = [];
afterEach(() => opened.splice(0).forEach((db) => db.close()));

function database(): Database.Database {
  const db = new Database(":memory:");
  opened.push(db);
  for (const statement of MIGRATIONS) db.exec(statement);
  return db;
}

const address = (bytes: Buffer) => assetIdentity(bytes) as ContentAddress;
let ids = 0;
const newId = () => (ids += 1).toString(16).padStart(24, "0");

function stage(db: Database.Database, key: string, bytes: Buffer): void {
  const check = checkFontFile(bytes);
  if (!check.ok) throw new Error(check.message);
  writeFonts(db, (f) =>
    f.upsertStage({ key, content: address(bytes), format: check.format, size: bytes.length, generation: 1, stagedAt: (ids += 1) }, { bytes }),
  );
}

const ref = (id: string, bytes: Buffer, family = "Mono"): FontRef => ({
  id,
  family,
  weight: "100 800",
  style: "normal",
  content: address(bytes),
  source: { file: `./assets/${id}.woff2` },
});
const held = (db: Database.Database) => db.prepare("SELECT held FROM fonts_stage ORDER BY source_key").pluck().all();
const fileRowid = (db: Database.Database, bytes: Buffer) =>
  db.prepare("SELECT rowid FROM fonts_file WHERE content_hash = ?").pluck().get(address(bytes));

describe("promoteFonts", () => {
  it("adds a face over the staged file, with the theme as origin, copying no bytes and releasing the stage hold", () => {
    const db = database();
    const bytes = woff2(900);
    stage(db, "K", bytes);
    const before = fileRowid(db, bytes);
    const outcomes = promoteFonts(db, { refs: [ref("fonts/0/0", bytes)], origin: "acme:theme@1", now: 50, newId });
    expect(outcomes).toEqual({ "fonts/0/0": { source: { file: "./assets/fonts/0/0.woff2" }, identity: address(bytes), outcome: "promoted" } });
    expect(listFaces(db)).toEqual([
      expect.objectContaining({ family: "Mono", weight: "100 800", style: "normal", content: address(bytes), source: "file", origin: "acme:theme@1", createdAt: 50 }),
    ]);
    expect(fileRowid(db, bytes)).toBe(before);
    expect(held(db)).toEqual([0]);
    expectFontInvariant(db);
  });

  it("reuses a face or a file the library already has, at any file count, before asking for staged bytes", () => {
    const db = database();
    const bytes = woff(500);
    const mine = addFontBytes(db, { family: "Mono", weight: "100 800", style: "normal", bytes, source: "url", sourceUrl: null });
    const outcomes = promoteFonts(db, { refs: [ref("same", bytes), ref("alias", bytes, "Mono Alias")], origin: "acme:theme@1", now: 50, newId });
    expect(outcomes.same?.outcome).toBe("reused");
    expect(outcomes.alias?.outcome).toBe("reused");
    // The person's face keeps its origin; the new declaration is a face over the same file.
    const faces = listFaces(db).sort((a, b) => a.family.localeCompare(b.family));
    expect(faces.map((face) => [face.family, face.origin, face.id === mine.face.id])).toEqual([
      ["Mono", null, true],
      ["Mono Alias", "acme:theme@1", false],
    ]);
  });

  it("answers missing when nothing is staged, below capacity, writing nothing and still promoting the other refs", () => {
    const db = database();
    const staged = woff2(900, 1);
    stage(db, "K", staged);
    const outcomes = promoteFonts(db, { refs: [ref("absent", woff2(999, 77)), ref("present", staged)], origin: "o", now: 1, newId });
    expect([outcomes.absent?.outcome, outcomes.present?.outcome]).toEqual(["missing", "promoted"]);
    expect(listFaces(db).map((face) => face.content)).toEqual([address(staged)]);
    expect(db.prepare("SELECT content_hash FROM fonts_file").pluck().all()).toEqual([address(staged)]);
    expectFontInvariant(db);
  });

  it.each([
    ["24 files", () => Array.from({ length: MAX_FONT_FILES }, (_, index) => woff2(200 + index, index))],
    ["256 faces", () => Array.from({ length: MAX_FONT_FACES }, () => woff(400))],
  ])("answers missing before full at %s when nothing is staged", (_label, files) => {
    const db = database();
    files().forEach((bytes, index) =>
      addFontBytes(db, { family: `F${index}`, weight: 400, style: "normal", bytes, source: "url", sourceUrl: null }),
    );
    expect(promoteFonts(db, { refs: [ref("x", woff2(999, 77))], origin: "o", now: 1, newId }).x?.outcome).toBe("missing");
  });

  it("answers full at 24 files, keeping the staged hold for a later retry, and adds nothing", () => {
    const db = database();
    for (let index = 0; index < MAX_FONT_FILES; index += 1) {
      addFontBytes(db, { family: `F${index}`, weight: 400, style: "normal", bytes: woff2(200 + index, index), source: "url", sourceUrl: null });
    }
    const bytes = woff2(999, 77);
    stage(db, "K", bytes);
    expect(promoteFonts(db, { refs: [ref("x", bytes)], origin: "o", now: 1, newId }).x?.outcome).toBe("full");
    expect(listFaces(db)).toHaveLength(MAX_FONT_FILES);
    expect(held(db)).toEqual([1]);
  });

  it("answers full at 256 faces even over a stored file", () => {
    const db = database();
    const bytes = woff(400);
    for (let index = 0; index < MAX_FONT_FACES; index += 1) {
      addFontBytes(db, { family: `F${index}`, weight: 400, style: "normal", bytes, source: "url", sourceUrl: null });
    }
    expect(promoteFonts(db, { refs: [ref("x", bytes, "New")], origin: "o", now: 1, newId }).x?.outcome).toBe("full");
  });

  it("runs as a savepoint inside the caller's transaction, so a failed publish keeps nothing", () => {
    const db = database();
    const bytes = woff2(900);
    stage(db, "K", bytes);
    expect(() =>
      db.transaction(() => {
        promoteFonts(db, { refs: [ref("fonts/0/0", bytes)], origin: "o", now: 1, newId });
        throw new Error("the publish failed after promotion");
      })(),
    ).toThrow("the publish failed");
    expect(listFaces(db)).toEqual([]);
    expect(held(db)).toEqual([1]);
  });
});
