// Promoting staged clips inside a publish: content already in the library is
// reused at any count, staged bytes become an entry while there is room, and
// a full library or missing bytes resolve to the plain backdrop. Real SQLite.
import Database from "better-sqlite3";
import { afterEach, describe, expect, it } from "vitest";
import { appearancePaths } from "../appearance/paths";
import { createAppearanceStore } from "../appearance/store";
import { assetIdentity } from "../contract/digest";
import { MIGRATIONS } from "../migrations";
import { backgroundCopy } from "./legacy-copy";
import { MAX_LIBRARY_ENTRIES, mediaInfoSchema } from "./model";
import type { ContentAddress } from "./content";
import { lookupMedia, readRange, withContent } from "./content-store";
import { promoteStaged, type PromotionRef } from "./promote";
import { mp4, png } from "./test-helpers";

const opened: Database.Database[] = [];
afterEach(() => opened.splice(0).forEach((db) => db.close()));

function setup() {
  const db = new Database(":memory:");
  opened.push(db);
  for (const statement of MIGRATIONS) db.exec(statement);
  const store = createAppearanceStore(db, { paths: appearancePaths, copy: backgroundCopy });
  store.start();
  return { db, store };
}

let rows = 0;
function insertLibrary(db: Database.Database, bytes: Buffer): string {
  rows += 1;
  const id = rows.toString(16).padStart(24, "0");
  db.prepare(
    `INSERT INTO background_media (id, name, kind, mime, size, bytes, source, source_url, created_at, content_hash)
     VALUES (?, 'mine', 'image', 'image/png', ?, ?, 'upload', NULL, ?, ?)`,
  ).run(id, bytes.length, bytes, rows, assetIdentity(bytes));
  return id;
}

function fill(db: Database.Database, count: number) {
  for (let index = 0; index < count; index += 1) insertLibrary(db, png(100 + index));
}

/** A stage row that holds its content's pieces, as a stage commit leaves it. */
function stageBytes(db: Database.Database, bytes: Buffer, key = "key-1") {
  const row = { key, asset: "clip", content: assetIdentity(bytes) as ContentAddress, mime: "video/mp4", kind: "video", size: bytes.length, generation: 1, stagedAt: 1 };
  db.transaction(() => withContent(db, (c) => c.upsertStage(row, { bytes })))();
}

const stageHeld = (db: Database.Database) => db.prepare("SELECT held FROM background_stage").pluck().get();
const pieceRows = (db: Database.Database) => db.prepare("SELECT rowid FROM background_chunk ORDER BY rowid").pluck().all();

const ref = (bytes: Buffer, source: PromotionRef["source"] = { file: "./assets/a.mp4" }): PromotionRef => ({
  id: "clip",
  content: assetIdentity(bytes) as PromotionRef["content"],
  name: "Sea",
  source,
});

const library = (db: Database.Database) =>
  db.prepare("SELECT id, name, kind, mime, size, source, source_url, content_hash, origin FROM background_media ORDER BY rowid").all() as Array<
    Record<string, unknown>
  >;

describe("promoteStaged", () => {
  it("makes staged bytes a library entry while there is room, with the theme as its origin", () => {
    const { db } = setup();
    fill(db, MAX_LIBRARY_ENTRIES - 1);
    const bytes = mp4(3000);
    stageBytes(db, bytes);
    const outcome = promoteStaged(db, { refs: [ref(bytes)], origin: "acme:theme", now: 42 });
    expect(outcome).toEqual({ clip: { source: { file: "./assets/a.mp4" }, identity: assetIdentity(bytes), outcome: "promoted" } });
    const added = library(db).at(-1)!;
    expect(added).toMatchObject({
      name: "Sea",
      kind: "video",
      mime: "video/mp4",
      size: 3000,
      source: "upload",
      source_url: null,
      content_hash: assetIdentity(bytes),
      origin: "acme:theme",
    });
    expect(added.id).toMatch(/^[0-9a-f]{24}$/);
    expect(readRange(db, lookupMedia(db, added.id as string)!, 0, bytes.length - 1)?.equals(bytes)).toBe(true);
    // The stage hold is dropped; the memo stays.
    expect(stageHeld(db)).toBe(0);
  });

  it("copies no bytes: the entry uses the pieces the stage commit wrote", () => {
    const { db } = setup();
    const bytes = mp4(2 * 1024 * 1024 + 50);
    stageBytes(db, bytes);
    const before = pieceRows(db);
    expect(promoteStaged(db, { refs: [ref(bytes)], origin: "acme:theme", now: 42 }).clip!.outcome).toBe("promoted");
    expect(pieceRows(db)).toEqual(before);
    expect(db.prepare("SELECT chunked, length(bytes) FROM background_media").raw().get()).toEqual([1, 0]);
  });

  it("records a URL clip as a url entry, so an older build's schema still reads the library", () => {
    const { db } = setup();
    const bytes = mp4(3000);
    stageBytes(db, bytes);
    promoteStaged(db, { refs: [ref(bytes, { url: "https://cdn.example.com/a.mp4" })], origin: "acme:theme", now: 42 });
    const added = library(db)[0]!;
    expect(added).toMatchObject({ source: "url", source_url: "https://cdn.example.com/a.mp4" });
    expect(mediaInfoSchema.shape.source.safeParse(added.source).success).toBe(true);
  });

  it("4: answers full at capacity: nothing inserted, nothing evicted, the bytes kept for a retry", () => {
    const { db } = setup();
    fill(db, MAX_LIBRARY_ENTRIES);
    const before = library(db);
    const bytes = mp4(3000);
    stageBytes(db, bytes);
    expect(promoteStaged(db, { refs: [ref(bytes)], origin: "acme:theme", now: 42 }).clip!.outcome).toBe("full");
    expect(library(db)).toEqual(before);
    expect(stageHeld(db)).toBe(1);
  });

  it("5: reuses content already in the library at capacity, the person's own upload included", () => {
    const { db } = setup();
    const bytes = png(777);
    insertLibrary(db, bytes);
    fill(db, MAX_LIBRARY_ENTRIES - 1);
    const before = library(db);
    expect(promoteStaged(db, { refs: [ref(bytes)], origin: "acme:theme", now: 42 }).clip!.outcome).toBe("reused");
    expect(library(db)).toEqual(before);
  });

  it("25: answers missing when nothing holds the bytes", () => {
    const { db } = setup();
    expect(promoteStaged(db, { refs: [ref(mp4(3000))], origin: "acme:theme", now: 42 }).clip!.outcome).toBe("missing");
    expect(library(db)).toEqual([]);
  });
});

describe("promotion inside publishPreset", () => {
  it("promotes in the publish's transaction, and the preset's content resolves to the new entry", () => {
    const { db, store } = setup();
    const bytes = mp4(3000);
    stageBytes(db, bytes);
    const claim = store.claim("acme:theme");
    const content = assetIdentity(bytes) as PromotionRef["content"];
    const outcome = store.publishPreset({
      ...claim,
      activation: { identity: "acme:theme" },
      preset: { "background.media": content },
      beforeCommit: (tx) => promoteStaged(tx, { refs: [ref(bytes)], origin: "acme:theme", now: 42 }),
    });
    expect(outcome.ok).toBe(true);
    const view = store.read();
    expect(view.values["background.media"]).toBe(library(db)[0]!.id);
    expect(view.activation?.assets?.clip?.outcome).toBe("promoted");
  });

  it("25: a publish whose staged bytes were dropped still commits, with missing and the plain fallback", () => {
    const { db, store } = setup();
    const bytes = mp4(3000);
    stageBytes(db, bytes);
    // The kind's quota drops the hold before the publish.
    db.transaction(() => withContent(db, (c) => c.unholdStage("key-1")))();
    expect(db.prepare("SELECT count(*) FROM background_chunk").pluck().get()).toBe(0);
    const claim = store.claim("acme:theme");
    const content = assetIdentity(bytes);
    const outcome = store.publishPreset({
      ...claim,
      activation: { identity: "acme:theme" },
      preset: { "background.media": content, "background.opacity": 0.3 },
      beforeCommit: (tx) => promoteStaged(tx, { refs: [ref(bytes)], origin: "acme:theme", now: 42 }),
    });
    expect(outcome.ok).toBe(true);
    const view = store.read();
    expect(view.activation?.assets?.clip?.outcome).toBe("missing");
    expect(view.values["background.media"]).toBeNull();
    expect(view.values["background.opacity"]).toBe(0.3);
    expect(view.issues).toContainEqual(expect.objectContaining({ path: "background.media", kind: "missing", requested: content }));
    expect(library(db)).toEqual([]);
  });

  it("2: a superseded publish promotes nothing", () => {
    const { db, store } = setup();
    const bytes = mp4(3000);
    stageBytes(db, bytes);
    const claim = store.claim("acme:theme");
    store.claim("other:theme");
    const outcome = store.publishPreset({
      ...claim,
      activation: { identity: "acme:theme" },
      preset: { "background.media": assetIdentity(bytes) },
      beforeCommit: (tx) => promoteStaged(tx, { refs: [ref(bytes)], origin: "acme:theme", now: 42 }),
    });
    expect(outcome).toMatchObject({ ok: false, code: "superseded" });
    expect(library(db)).toEqual([]);
    expect(stageHeld(db)).toBe(1);
  });
});
