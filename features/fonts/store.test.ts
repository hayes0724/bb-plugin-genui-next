// The font store: one row per unique file, held by faces and by staged
// imports; every write through one FontsTx per transaction, releases deferred
// to its end, IMMEDIATE write transactions, and no other writer. Real SQLite
// with the shipped migrations; the invariant check runs after every FontsTx
// (vitest.setup.ts).
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import Database from "better-sqlite3";
import { afterEach, describe, expect, it } from "vitest";
import { assetIdentity } from "../contract/digest";
import { MIGRATIONS } from "../migrations";
import { assertFontInvariant, expectFontInvariant, fontInvariantErrors } from "./fonts-invariant.fixture";
import { MAX_FONT_FACES, MAX_FONT_FILES, checkFontFile } from "./format";
import {
  FontInvariantError,
  FontStoreError,
  admitFace,
  listFaces,
  servedFile,
  setFontCheck,
  withFonts,
  writeFonts,
  type ContentAddress,
  type FontStageRow,
  type NewFace,
} from "./store";
import { otf, ttf, woff, woff2 } from "./test-helpers";

const opened: Database.Database[] = [];
const dirs: string[] = [];
afterEach(() => {
  opened.splice(0).forEach((db) => db.close());
  dirs.splice(0).forEach((dir) => rmSync(dir, { recursive: true, force: true }));
});

function database(path = ":memory:"): Database.Database {
  const db = new Database(path);
  opened.push(db);
  for (const statement of MIGRATIONS) db.exec(statement);
  return db;
}

const address = (bytes: Buffer) => assetIdentity(bytes) as ContentAddress;
let ids = 0;
const nextId = () => (ids += 1).toString(16).padStart(24, "0");

function face(bytes: Buffer, overrides: Partial<NewFace> = {}): NewFace {
  return {
    id: nextId(),
    family: "Inter",
    weight: "400",
    style: "normal",
    content: address(bytes),
    source: "url",
    sourceUrl: "https://example.com/inter.woff2",
    origin: null,
    createdAt: 1,
    ...overrides,
  };
}

function stageRow(key: string, bytes: Buffer, generation = 1): FontStageRow {
  const check = checkFontFile(bytes);
  return { key, content: address(bytes), format: check.ok ? check.format : "woff2", size: bytes.length, generation, stagedAt: (ids += 1) };
}

const count = (db: Database.Database, table: string) => db.prepare(`SELECT count(*) FROM ${table}`).pluck().get() as number;
const fileRowid = (db: Database.Database, bytes: Buffer) =>
  db.prepare("SELECT rowid FROM fonts_file WHERE content_hash = ?").pluck().get(address(bytes)) as number | undefined;
const held = (db: Database.Database, key: string) => db.prepare("SELECT held FROM fonts_stage WHERE source_key = ?").pluck().get(key);

describe("font store", () => {
  describe("files and faces", () => {
    it("stores a file once, with its format and size, and serves it while a face holds it", () => {
      const db = database();
      const bytes = woff2(500);
      writeFonts(db, (f) => {
        expect(f.putFile(address(bytes), bytes, 7)).toBe("woff2");
        expect(f.addFace(face(bytes))).toMatchObject({ outcome: "added" });
        expect(f.putFile(address(bytes), bytes, 8)).toBe("woff2");
      });
      expect(db.prepare("SELECT format, size, created_at FROM fonts_file").all()).toEqual([{ format: "woff2", size: 500, created_at: 7 }]);
      expect(servedFile(db, address(bytes))).toEqual({ format: "woff2", size: 500, bytes });
      expectFontInvariant(db);
    });

    it.each([
      ["bytes whose address is another's", () => [address(woff2(500, 1)), woff2(500)] as const],
      ["bytes that are not a font", () => [address(Buffer.from("<html>".padEnd(64))), Buffer.from("<html>".padEnd(64))] as const],
    ])("refuses %s", (_label, input) => {
      const db = database();
      const [content, bytes] = input();
      expect(() => writeFonts(db, (f) => f.putFile(content, bytes, 1))).toThrow(FontStoreError);
      expect(count(db, "fonts_file")).toBe(0);
    });

    it("refuses a face whose file is not stored (F1)", () => {
      const db = database();
      expect(() => writeFonts(db, (f) => f.addFace(face(woff2(300))))).toThrow(FontStoreError);
      expect(count(db, "fonts_face")).toBe(0);
    });

    it("adds one face per family, weight, style and file, and answers the existing face's id", () => {
      const db = database();
      const bytes = ttf(600);
      const first = face(bytes);
      writeFonts(db, (f) => {
        f.putFile(first.content, bytes, 1);
        expect(f.addFace(first)).toEqual({ outcome: "added", id: first.id });
        expect(f.addFace({ ...first, id: nextId(), origin: "theme" })).toEqual({ outcome: "exists", id: first.id });
        // Another family on the same file is another face, and no second file.
        expect(f.addFace({ ...first, id: nextId(), family: "Inter Display" })).toMatchObject({ outcome: "added" });
      });
      expect(count(db, "fonts_face")).toBe(2);
      expect(count(db, "fonts_file")).toBe(1);
      expect(listFaces(db).map((entry) => entry.family)).toEqual(["Inter", "Inter Display"]);
    });

    it("frees a removed face's file only when nothing else holds it", () => {
      const db = database();
      const shared = otf(700);
      const alone = woff(800);
      const a = face(shared);
      const b = face(shared, { family: "Other" });
      const c = face(alone);
      writeFonts(db, (f) => {
        f.putFile(a.content, shared, 1);
        f.putFile(c.content, alone, 1);
        f.addFace(a);
        f.addFace(b);
        f.addFace(c);
      });
      expect(writeFonts(db, (f) => f.removeFace(a.id))).toBe(true);
      expect(fileRowid(db, shared)).toBeDefined();
      writeFonts(db, (f) => f.removeFace(c.id));
      expect(fileRowid(db, alone)).toBeUndefined();
      expect(writeFonts(db, (f) => f.removeFace("f".repeat(24)))).toBe(false);
      // A held stage row keeps a file whose last face goes.
      writeFonts(db, (f) => f.upsertStage(stageRow("K", shared), { bytes: shared }));
      writeFonts(db, (f) => f.removeFace(b.id));
      expect(fileRowid(db, shared)).toBeDefined();
      expectFontInvariant(db);
    });

    it("releases at the end of the change: removing the last face and adding another in one change keeps the file, not rewritten", () => {
      for (const removeFirst of [true, false]) {
        const db = database();
        const bytes = woff2(900);
        const first = face(bytes);
        writeFonts(db, (f) => {
          f.putFile(first.content, bytes, 1);
          f.addFace(first);
        });
        writeFonts(db, (f) => f.putFile(address(woff2(100, 9)), woff2(100, 9), 2) && f.addFace(face(woff2(100, 9))));
        const before = fileRowid(db, bytes);
        writeFonts(db, (f) => {
          if (removeFirst) f.removeFace(first.id);
          f.addFace(face(bytes, { family: "Second" }));
          if (!removeFirst) f.removeFace(first.id);
        });
        expect(fileRowid(db, bytes), removeFirst ? "removed first" : "added first").toBe(before);
      }
    });
  });

  describe("staged imports", () => {
    it("holds a staged file, keeps the hold, releases it to a memo, and frees the file at the end of that change", () => {
      const db = database();
      const bytes = woff2(1000);
      const row = stageRow("K", bytes);
      writeFonts(db, (f) => f.upsertStage(row, { bytes }));
      expect(held(db, "K")).toBe(1);
      expect(fileRowid(db, bytes)).toBeDefined();
      // Nothing is served from a stage hold.
      expect(servedFile(db, row.content)).toBeUndefined();
      writeFonts(db, (f) => f.upsertStage({ ...row, generation: 2 }, "keep"));
      expect(held(db, "K")).toBe(1);
      writeFonts(db, (f) => f.upsertStage({ ...row, generation: 3 }, "none"));
      expect(held(db, "K")).toBe(0);
      expect(fileRowid(db, bytes)).toBeUndefined();
      expectFontInvariant(db);
    });

    it("refuses to keep a hold the row does not have", () => {
      const db = database();
      expect(() => writeFonts(db, (f) => f.upsertStage(stageRow("K", woff2(100)), "keep"))).toThrow(FontStoreError);
      expect(count(db, "fonts_stage")).toBe(0);
    });

    it("refuses a staged copy whose bytes are not the row's", () => {
      const db = database();
      const row = stageRow("K", woff2(100));
      expect(() => writeFonts(db, (f) => f.upsertStage(row, { bytes: woff2(100, 3) }))).toThrow(FontStoreError);
    });

    it("unholds every stage row of a content, and caps memo rows but never held ones", () => {
      const db = database();
      const bytes = woff2(300);
      writeFonts(db, (f) => {
        f.upsertStage(stageRow("A", bytes), { bytes });
        f.upsertStage(stageRow("B", bytes), { bytes });
        f.addFace(face(bytes));
        f.unholdContent(address(bytes));
      });
      expect([held(db, "A"), held(db, "B")]).toEqual([0, 0]);
      writeFonts(db, (f) => {
        for (const key of ["C", "D", "E"]) f.upsertStage(stageRow(key, woff2(200, key.charCodeAt(0))), { bytes: woff2(200, key.charCodeAt(0)) });
        f.unholdStage("C");
        f.capMemo(1);
      });
      // Memo rows A, B and C: the newest (C) stays; held D and E stay.
      expect((db.prepare("SELECT source_key FROM fonts_stage ORDER BY source_key").pluck().all() as string[])).toEqual(["C", "D", "E"]);
      expectFontInvariant(db);
    });
  });

  describe("capacity", () => {
    function fill(db: Database.Database, files: number, facesPerFile = 1): Buffer[] {
      const stored: Buffer[] = [];
      writeFonts(db, (f) => {
        for (let index = 0; index < files; index += 1) {
          const bytes = woff2(100 + index, index);
          stored.push(bytes);
          f.putFile(address(bytes), bytes, 1);
          for (let copy = 0; copy < facesPerFile; copy += 1) f.addFace(face(bytes, { family: `Family ${index} ${copy}` }));
        }
      });
      return stored;
    }

    it("reuses before checking room: a stored face at any count, a stored file while faces remain, else room until 24 files", () => {
      const db = database();
      const stored = fill(db, MAX_FONT_FILES);
      const existing = listFaces(db)[0]!;
      expect(admitFace(db, { family: existing.family, weight: existing.weight, style: existing.style, content: existing.content })).toEqual({
        admit: "exists",
        id: existing.id,
      });
      expect(admitFace(db, { family: "New", weight: "400", style: "normal", content: address(stored[0]!) })).toEqual({ admit: "file" });
      expect(admitFace(db, { family: "New", weight: "400", style: "normal", content: address(woff2(999)) })).toEqual({ admit: "full", what: "files" });
      const roomy = database();
      fill(roomy, MAX_FONT_FILES - 1);
      expect(admitFace(roomy, { family: "New", weight: "400", style: "normal", content: address(woff2(999)) })).toEqual({ admit: "room" });
    });

    it("refuses a 257th face, and still answers an existing face at 256", () => {
      const db = database();
      const per = Math.ceil(MAX_FONT_FACES / 16);
      fill(db, 16, per);
      expect(count(db, "fonts_face")).toBe(MAX_FONT_FACES);
      const existing = listFaces(db)[5]!;
      expect(admitFace(db, { family: "Another", weight: "400", style: "normal", content: existing.content })).toEqual({ admit: "full", what: "faces" });
      expect(admitFace(db, { family: existing.family, weight: existing.weight, style: existing.style, content: existing.content })).toMatchObject({
        admit: "exists",
      });
    });
  });

  describe("the handle", () => {
    it("runs only inside a transaction, once per transaction", () => {
      const db = database();
      expect(() => withFonts(db, () => 1)).toThrow(FontStoreError);
      expect(() => db.transaction(() => withFonts(db, () => withFonts(db, () => 1)))()).toThrow(FontStoreError);
    });

    it("rolls back its savepoint when the body throws, so a caller that catches commits none of it", () => {
      const db = database();
      const bytes = woff2(400);
      db.transaction(() => {
        db.prepare("INSERT INTO background_state (id, settings, active_id) VALUES (1, '{}', NULL)").run();
        try {
          withFonts(db, (f) => {
            f.upsertStage(stageRow("K", bytes), { bytes });
            throw new Error("late failure");
          });
        } catch {
          // The caller carries on.
        }
      })();
      expect(count(db, "background_state")).toBe(1);
      expect([count(db, "fonts_stage"), count(db, "fonts_file")]).toEqual([0, 0]);
    });

    it("reports a failed check as a FontInvariantError and rolls the change back", () => {
      const db = database();
      setFontCheck(() => {
        throw new Error("planted break");
      });
      try {
        expect(() => writeFonts(db, (f) => f.upsertStage(stageRow("K", woff2(100)), { bytes: woff2(100) }))).toThrow(FontInvariantError);
      } finally {
        setFontCheck(assertFontInvariant);
      }
      expect(count(db, "fonts_file")).toBe(0);
    });

    it("writes in IMMEDIATE transactions: another connection cannot write while a font change is open", () => {
      const dir = mkdtempSync(join(tmpdir(), "fonts-immediate-"));
      dirs.push(dir);
      const path = join(dir, "db.sqlite");
      const db = database(path);
      db.pragma("journal_mode = WAL");
      const other = new Database(path);
      opened.push(other);
      other.pragma("busy_timeout = 0");
      let otherWrite: unknown = null;
      writeFonts(db, () => {
        // Nothing written yet by this change: a deferred transaction would still let `other` write.
        try {
          other.prepare("INSERT INTO background_state (id, settings, active_id) VALUES (1, '{}', NULL)").run();
        } catch (error) {
          otherWrite = error;
        }
      });
      expect((otherWrite as { code?: string } | null)?.code).toBe("SQLITE_BUSY");
    });

    it("keeps F1–F3 visible to the check: a planted orphan file is reported", () => {
      const db = database();
      db.prepare("INSERT INTO fonts_file (content_hash, format, size, bytes, created_at) VALUES (?, 'woff2', 100, ?, 1)").run(
        address(woff2(100)),
        woff2(100),
      );
      expect(fontInvariantErrors(db)).toEqual([`F3: file ${address(woff2(100))} has no holder`]);
    });
  });
});

// ---- The guard: no other writer -------------------------------------------------

const ROOT = join(import.meta.dirname, "..", "..");

/** Named exemptions, each with its reason. Nothing else is exempt. */
const EXEMPT: Record<string, string> = {
  "features/fonts/store.ts": "the store itself",
  "features/migrations.ts": "its SQL creates these tables",
  "features/migrations-harness.ts": "it seeds and checks the populated fixture",
};

const quoted = (name: string) => String.raw`\\?["'\x60\[]?${name}\\?["'\x60\]]?`;
const table = (name: string) => String.raw`(?:${quoted(String.raw`\w+`)}\s*\.\s*)?${quoted(name)}(?!\w)`;
const WRITE = String.raw`\b(?:(?:INSERT|REPLACE)(?:\s+OR\s+\w+)?\s+INTO|DELETE\s+FROM|UPDATE(?:\s+OR\s+\w+)?)\s+`;
const RULES: Array<[RegExp, string]> = ["fonts_file", "fonts_face", "fonts_stage"].map((name) => [
  new RegExp(WRITE + table(name), "i"),
  `writes ${name}`,
]);

function fontWriters(source: string): string[] {
  return RULES.filter(([pattern]) => pattern.test(source)).map(([, what]) => what);
}

function sources(directory: string): string[] {
  return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    if (["node_modules", "dist", ".git"].includes(entry.name)) return [];
    const path = join(directory, entry.name);
    if (entry.isDirectory()) return sources(path);
    return /\.tsx?$/.test(entry.name) && !/\.test\.tsx?$/.test(entry.name) && !/\.fixture\.tsx?$/.test(entry.name) ? [path] : [];
  });
}

describe("font store guard", () => {
  it("finds no writer of the font tables outside the store and the named exemptions", () => {
    const found = sources(ROOT)
      .map((path) => relative(ROOT, path))
      .filter((path) => EXEMPT[path] === undefined)
      .flatMap((path) => fontWriters(readFileSync(join(ROOT, path), "utf8")).map((what) => `${path} ${what}`));
    expect(found).toEqual([]);
  });

  it("catches a planted writer of each table, quoted, qualified or as REPLACE", () => {
    const planted = [
      'db.prepare("INSERT INTO fonts_file VALUES (?)")',
      'db.prepare("DELETE FROM fonts_face WHERE id = ?")',
      "db.prepare(`UPDATE fonts_stage SET held = 0`)",
      'db.prepare("REPLACE INTO \\"fonts_face\\" (id) VALUES (?)")',
      "db.prepare(`insert or ignore into main.[fonts_file] (content_hash) VALUES (?)`)",
    ];
    for (const source of planted) expect(fontWriters(source), source).not.toEqual([]);
    expect(fontWriters('db.prepare("SELECT bytes FROM fonts_file WHERE content_hash = ?")')).toEqual([]);
    expect(fontWriters('db.prepare("DELETE FROM fonts_file_archive")')).toEqual([]);
  });
});
