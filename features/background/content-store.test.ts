// The content store: media bytes in content-addressed pieces, and every change
// to who holds them. Real SQLite with the shipped migrations; the store's
// invariant check runs after every ContentTx (vitest.setup.ts).
import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import Database from "better-sqlite3";
import { afterEach, describe, expect, it } from "vitest";
import { assetIdentity } from "../contract/digest";
import { MIGRATIONS } from "../migrations";
import type { ContentAddress } from "./content";
import { assertContentInvariant, contentInvariantErrors, expectContentInvariant } from "./content-invariant.fixture";
import {
  ContentInvariantError,
  ContentStoreError,
  MEDIA_CHUNK_BYTES,
  lookupMedia,
  readRange,
  setContentCheck,
  startContent,
  uploadChunksMatch,
  withContent,
  type ContentTx,
  type NewLibraryRow,
  type StageRow,
} from "./content-store";
import { mp4 } from "./test-helpers";

/** `size` bytes of a pattern that differs per seed; the store does not sniff. */
function bytesOf(size: number, seed = 0): Buffer {
  const buffer = Buffer.alloc(size);
  for (let index = 0; index < size; index += 1) buffer[index] = (index * 31 + seed * 7 + 1) % 251;
  return buffer;
}

const C = MEDIA_CHUNK_BYTES;
const opened: Database.Database[] = [];
afterEach(() => opened.splice(0).forEach((db) => db.close()));

function database(): Database.Database {
  const db = new Database(":memory:");
  opened.push(db);
  for (const statement of MIGRATIONS) db.exec(statement);
  return db;
}

/** One transaction with its ContentTx, as every caller runs it. */
const commit = <T>(db: Database.Database, body: (c: ContentTx) => T): T => db.transaction(() => withContent(db, body))();

let ids = 0;
const nextId = () => (ids += 1).toString(16).padStart(24, "0");
const address = (bytes: Buffer) => assetIdentity(bytes) as ContentAddress;

function libraryRow(bytes: Buffer, overrides: Partial<NewLibraryRow> = {}): NewLibraryRow {
  return {
    id: nextId(),
    name: "clip",
    content: address(bytes),
    kind: "video",
    mime: "video/mp4",
    size: bytes.length,
    source: "upload",
    sourceUrl: null,
    createdAt: ids,
    origin: null,
    ...overrides,
  };
}

function stageRow(key: string, bytes: Buffer, generation = 1): StageRow {
  return { key, asset: "clip", content: address(bytes), mime: "video/mp4", kind: "video", size: bytes.length, generation, stagedAt: ids++ };
}

/** A library row the way an older build stores it: bytes in its own column. */
function insertOlder(db: Database.Database, bytes: Buffer, hash: string | null = address(bytes)): string {
  const id = nextId();
  db.prepare(
    `INSERT INTO background_media (id, name, kind, mime, size, bytes, source, source_url, created_at, content_hash)
     VALUES (?, 'older', 'video', 'video/mp4', ?, ?, 'upload', NULL, ?, ?)`,
  ).run(id, bytes.length, bytes, ids, hash);
  return id;
}

const pieces = (db: Database.Database, hash: string) =>
  db.prepare("SELECT count(*) FROM background_chunk WHERE content_hash = ?").pluck().get(hash) as number;
const held = (db: Database.Database, key: string) =>
  (db.prepare("SELECT held FROM background_stage WHERE source_key = ?").pluck().get(key) as number | null | undefined) ?? null;

describe("content store", () => {
  it("pins the piece size to 2 MiB, the upload chunk size", () => {
    expect(MEDIA_CHUNK_BYTES).toBe(2 * 1024 * 1024);
  });

  describe("readRange, both layouts, at every piece edge", () => {
    const sizes = [1, C - 1, C, C + 1, 2 * C + 3];
    for (const size of sizes) {
      it(`serves every edge range of a ${size}-byte content the same in both layouts`, () => {
        const db = database();
        const bytes = bytesOf(size);
        const row = libraryRow(bytes);
        commit(db, (c) => c.insertLibrary(row, { bytes }));
        const older = insertOlder(db, bytes);
        const ranges: Array<[number, number]> = [
          [0, 0],
          [0, size - 1],
          [size - 1, size - 1],
        ];
        for (let edge = C; edge < size; edge += C) {
          ranges.push([edge - 1, edge], [edge - 1, edge - 1], [edge, edge], [edge, size - 1], [0, edge - 1]);
        }
        for (const id of [row.id, older]) {
          const stored = lookupMedia(db, id)!;
          for (const [start, end] of ranges) {
            const got = readRange(db, stored, start, end);
            expect(got?.equals(bytes.subarray(start, end + 1)), `${stored.chunked === 1 ? "chunked" : "older"} ${start}-${end}`).toBe(true);
          }
          expect(readRange(db, stored, 0, size), "past the end").toBeNull();
        }
        expectContentInvariant(db);
      });
    }

    it("answers null for a set with a missing or short piece", () => {
      const db = database();
      const bytes = mp4(C + 10);
      const row = libraryRow(bytes);
      commit(db, (c) => c.insertLibrary(row, { bytes }));
      const stored = lookupMedia(db, row.id)!;
      db.prepare("UPDATE background_chunk SET bytes = substr(bytes, 1, 5) WHERE content_hash = ? AND chunk_index = 1").run(row.content);
      expect(readRange(db, stored, C, C + 9)).toBeNull();
      db.prepare("DELETE FROM background_chunk WHERE content_hash = ? AND chunk_index = 1").run(row.content);
      expect(readRange(db, stored, C, C + 9)).toBeNull();
      expect(readRange(db, stored, 0, 9)?.equals(bytes.subarray(0, 10))).toBe(true);
    });
  });

  describe("holders", () => {
    // Every combination of the other holders, while the one stage hold on H is dropped.
    const kinds = ["libraryChunked", "libraryOlder", "stageHeld", "stageMemo"] as const;
    for (let mask = 0; mask < 1 << kinds.length; mask += 1) {
      const present = kinds.filter((_, bit) => (mask & (1 << bit)) !== 0);
      it(`settle keeps H's set exactly while a holder is left: {${present.join(", ")}}`, () => {
        const db = database();
        const bytes = mp4(C + 7);
        const content = address(bytes);
        commit(db, (c) => c.upsertStage(stageRow("k0", bytes), { bytes }));
        if (present.includes("libraryChunked")) commit(db, (c) => c.insertLibrary(libraryRow(bytes), { bytes }));
        if (present.includes("libraryOlder")) insertOlder(db, bytes);
        if (present.includes("stageHeld")) commit(db, (c) => c.upsertStage(stageRow("k1", bytes), { bytes }));
        if (present.includes("stageMemo")) commit(db, (c) => c.upsertStage(stageRow("k2", bytes), "none"));
        commit(db, (c) => c.unholdStage("k0"));
        const kept = present.includes("libraryChunked") || present.includes("stageHeld");
        expect(pieces(db, content)).toBe(kept ? 2 : 0);
        expectContentInvariant(db);
      });
    }

    it("removing a chunked row releases its set unless another row holds it; an older row holds nothing", () => {
      const db = database();
      const bytes = mp4(300);
      const a = libraryRow(bytes);
      const b = libraryRow(bytes);
      commit(db, (c) => c.insertLibrary(a, { bytes }));
      commit(db, (c) => c.insertLibrary(b, { bytes }));
      insertOlder(db, bytes);
      expect(pieces(db, a.content)).toBe(1);
      expect(commit(db, (c) => c.removeLibrary(a.id))).toBe(true);
      expect(pieces(db, a.content)).toBe(1);
      commit(db, (c) => c.removeLibrary(b.id));
      expect(pieces(db, a.content)).toBe(0);
      expect(commit(db, (c) => c.removeLibrary("f".repeat(24)))).toBe(false);
    });

    // In one ContentTx, library row L is removed and another holder of its
    // content appears, in either order; after the change that holder is the
    // only one. The set must be neither deleted nor rewritten. A removal that
    // released at once, under a holder query that missed this kind of holder,
    // fails here, apart from the ordering table's sample. Where the new holder
    // needs it (a re-stage keeps K's hold; a promotion takes it), K holds the
    // content before the change too.
    const newHolders: Array<{ holder: string; needsK: boolean; hold: (c: ContentTx, bytes: Buffer) => void }> = [
      { holder: "a new stage key (with bytes)", needsK: false, hold: (c, bytes) => c.upsertStage(stageRow("K2", bytes, 2), { bytes }) },
      { holder: "K re-staged at generation 2", needsK: true, hold: (c, bytes) => c.upsertStage(stageRow("K", bytes, 2), "keep") },
      {
        holder: "a promoted library row",
        needsK: true,
        hold: (c, bytes) => c.promote({ id: nextId(), name: "promoted", content: address(bytes), source: "upload", sourceUrl: null, createdAt: 1, origin: "theme" }),
      },
    ];
    for (const { holder, needsK, hold } of newHolders) {
      for (const removeFirst of [false, true]) {
        it(`removing a library row keeps the set when the same change gives it to ${holder} (${removeFirst ? "removed first" : "held first"})`, () => {
          const db = database();
          const bytes = mp4(C + 7);
          const library = libraryRow(bytes);
          commit(db, (c) => {
            c.insertLibrary(library, { bytes });
            if (needsK) c.upsertStage(stageRow("K", bytes), { bytes });
          });
          // Another set after H's, so a rewritten H would take new rowids (SQLite reuses the highest ones after a delete).
          const other = libraryRow(mp4(100));
          commit(db, (c) => c.insertLibrary(other, { bytes: mp4(100) }));
          const before = db.prepare("SELECT rowid FROM background_chunk ORDER BY rowid").pluck().all();
          commit(db, (c) => {
            if (removeFirst) c.removeLibrary(library.id);
            hold(c, bytes);
            if (!removeFirst) c.removeLibrary(library.id);
          });
          // The new holder and the other row.
          const holders =
            (db.prepare("SELECT count(*) FROM background_media WHERE chunked = 1").pluck().get() as number) +
            (db.prepare("SELECT count(*) FROM background_stage WHERE held = 1").pluck().get() as number);
          expect(holders).toBe(2);
          expect(pieces(db, library.content)).toBe(2);
          expect(db.prepare("SELECT rowid FROM background_chunk ORDER BY rowid").pluck().all()).toEqual(before);
          expectContentInvariant(db);
        });
      }
    }

    it("writes a set once: a second writer of the same content adds and changes nothing", () => {
      const db = database();
      const bytes = mp4(C + 3);
      commit(db, (c) => c.upsertStage(stageRow("k", bytes), { bytes }));
      const snapshot = () =>
        (db.prepare("SELECT rowid, bytes FROM background_chunk ORDER BY rowid").all() as { rowid: number; bytes: Buffer }[]).map(
          (row) => `${row.rowid}:${address(row.bytes)}`,
        );
      const before = snapshot();
      commit(db, (c) => c.insertLibrary(libraryRow(bytes), { bytes }));
      commit(db, (c) => c.upsertStage(stageRow("k2", bytes), { bytes }));
      expect(snapshot()).toEqual(before);
    });
  });

  describe("order independence (P1, P2)", () => {
    // One content H. Before: K1 and K hold H, and library row L is chunked with H.
    type Op = "unholdK1" | "holdK2" | "keepK2" | "dedupeK" | "promote" | "removeL";
    const ops: Op[] = ["unholdK1", "holdK2", "keepK2", "dedupeK", "promote", "removeL"];
    const permutations = (items: Op[]): Op[][] =>
      items.length <= 1 ? [items] : items.flatMap((item, index) => permutations([...items.slice(0, index), ...items.slice(index + 1)]).map((rest) => [item, ...rest]));

    // The five steps that change who holds H depend on each other's order:
    // "promote" finds a held stage row or returns "missing", then unholds
    // every stage row of H, and "keepK2" is refused unless K2 holds H. So
    // every ordering of those five runs (120). "removeL" only notes H for the
    // settle at the end and no other step reads L, so its place cannot change
    // the outcome: it takes each of its six places in turn, 20 times each.
    // Rev 1's counterexample (a), unhold K1 then hold K2, is among the 120;
    // (b) is row 27 below.
    const orderings = (): Op[][] =>
      permutations(ops.filter((op) => op !== "removeL")).map((order, index) => {
        const place = index % ops.length;
        return [...order.slice(0, place), "removeL" as const, ...order.slice(place)];
      });

    it("covers every ordering of the five that depend on order, and every place of removeL", () => {
      const all = orderings();
      expect(all).toHaveLength(120);
      expect(new Set(all.map((order) => order.filter((op) => op !== "removeL").join())).size).toBe(120);
      for (let place = 0; place < ops.length; place += 1) {
        expect(all.filter((order) => order.indexOf("removeL") === place), `removeL at ${place}`).toHaveLength(20);
      }
    });

    it("ends in a state that satisfies L1–L4 for every ordering of the hold changes in one transaction", () => {
      const bytes = mp4(200);
      const content = address(bytes);
      const db = database();
      const library = libraryRow(bytes);
      commit(db, (c) => {
        c.upsertStage(stageRow("K1", bytes), { bytes });
        c.upsertStage(stageRow("K", bytes), { bytes });
        c.insertLibrary(library, { bytes });
      });
      const run = (c: ContentTx, op: Op) => {
        if (op === "unholdK1") c.unholdStage("K1");
        if (op === "holdK2") c.upsertStage(stageRow("K2", bytes, 2), { bytes });
        if (op === "keepK2") c.upsertStage(stageRow("K2", bytes, 2), "keep");
        if (op === "dedupeK") c.upsertStage(stageRow("K", bytes, 2), "none");
        if (op === "promote") c.promote({ id: nextId(), name: "promoted", content, source: "upload", sourceUrl: null, createdAt: 1, origin: "theme" });
        if (op === "removeL") c.removeLibrary(library.id);
      };
      let committed = 0;
      const problems: string[] = [];
      // One check per ordering, here: the hook is off inside the loop, and this
      // check covers L1–L4 and re-hashes H. It also runs after a refusal, when
      // the savepoint must have left the starting state.
      setContentCheck(null);
      try {
        for (const order of orderings()) {
          // "keep" is refused unless K2 holds H at that moment: held by "holdK2"
          // and not since dropped by "promote". A refusal rolls back the whole change.
          const [hold, keep, promote] = [order.indexOf("holdK2"), order.indexOf("keepK2"), order.indexOf("promote")];
          const refused = !(hold < keep && !(hold < promote && promote < keep));
          // Each ordering runs in a transaction rolled back afterwards, so all start alike.
          db.exec("BEGIN");
          try {
            let threw = false;
            try {
              withContent(db, (c) => order.forEach((op) => run(c, op)));
            } catch (error) {
              if (!(error instanceof ContentStoreError)) problems.push(`${order.join(" → ")}: ${String(error)}`);
              threw = true;
            }
            if (threw !== refused) problems.push(`${order.join(" → ")}: ${threw ? "refused" : "committed"}`);
            for (const error of contentInvariantErrors(db, [content])) problems.push(`${order.join(" → ")}: ${error}`);
            if (!threw) committed += 1;
          } finally {
            db.exec("ROLLBACK");
          }
        }
      } finally {
        setContentCheck(assertContentInvariant);
      }
      expect(problems).toEqual([]);
      expect(committed).toBeGreaterThan(0);
    });

    it("row 26: dropping an older hold and holding the same content under a new key, in either order, keeps the set", () => {
      for (const unholdFirst of [true, false]) {
        const db = database();
        const bytes = mp4(C + 1);
        commit(db, (c) => c.upsertStage(stageRow("K1", bytes), { bytes }));
        const before = db.prepare("SELECT rowid FROM background_chunk ORDER BY rowid").pluck().all();
        commit(db, (c) => {
          if (unholdFirst) c.unholdStage("K1");
          c.upsertStage(stageRow("K2", bytes, 2), { bytes });
          if (!unholdFirst) c.unholdStage("K1");
        });
        expect(held(db, "K1")).toBe(0);
        expect(held(db, "K2")).toBe(1);
        // Neither deleted nor rewritten.
        expect(db.prepare("SELECT rowid FROM background_chunk ORDER BY rowid").pluck().all()).toEqual(before);
      }
    });

    it("row 27: a dedupe hit on a held row whose library match is in the older layout releases the set in that commit", () => {
      const db = database();
      const bytes = mp4(500);
      commit(db, (c) => c.upsertStage(stageRow("K", bytes), { bytes }));
      insertOlder(db, bytes);
      commit(db, (c) => c.upsertStage(stageRow("K", bytes, 2), "none"));
      expect(held(db, "K")).toBe(0);
      expect(pieces(db, address(bytes))).toBe(0);
    });

    it("a re-keyed stage row's old content is released if nothing else holds it (row 10)", () => {
      const db = database();
      const first = mp4(400);
      const second = mp4(401);
      commit(db, (c) => c.upsertStage(stageRow("K", first), { bytes: first }));
      commit(db, (c) => c.upsertStage(stageRow("K", second, 2), { bytes: second }));
      expect(pieces(db, address(first))).toBe(0);
      expect(pieces(db, address(second))).toBe(1);
    });
  });

  describe("refusals and the savepoint", () => {
    it("refuses keep on a row that does not hold that content, and rolls back the whole change", () => {
      const db = database();
      const bytes = mp4(100);
      const other = mp4(101);
      commit(db, (c) => c.upsertStage(stageRow("K", bytes), "none"));
      expect(() =>
        commit(db, (c) => {
          c.upsertStage(stageRow("J", other), { bytes: other });
          c.upsertStage(stageRow("K", bytes), "keep");
        }),
      ).toThrow(ContentStoreError);
      expect(held(db, "J")).toBeNull();
      expect(pieces(db, address(other))).toBe(0);
    });

    it("promote with no held stage row writes nothing and answers missing (29.3 row 25)", () => {
      const db = database();
      const bytes = mp4(100);
      commit(db, (c) => c.upsertStage(stageRow("K", bytes), "none"));
      const outcome = commit(db, (c) =>
        c.promote({ id: nextId(), name: "x", content: address(bytes), source: "upload", sourceUrl: null, createdAt: 1, origin: "theme" }),
      );
      expect(outcome).toBe("missing");
      expect(db.prepare("SELECT count(*) FROM background_media").pluck().get()).toBe(0);
    });

    it("promote inserts the library row, drops every stage hold on the content, and copies no bytes", () => {
      const db = database();
      const bytes = mp4(C + 9);
      commit(db, (c) => {
        c.upsertStage(stageRow("K", bytes), { bytes });
        c.upsertStage(stageRow("K2", bytes), { bytes });
      });
      const before = db.prepare("SELECT rowid FROM background_chunk ORDER BY rowid").pluck().all();
      const id = nextId();
      const outcome = commit(db, (c) =>
        c.promote({ id, name: "Sea", content: address(bytes), source: "url", sourceUrl: "https://cdn.example.com/a.mp4", createdAt: 9, origin: "acme:theme" }),
      );
      expect(outcome).toBe("promoted");
      expect([held(db, "K"), held(db, "K2")]).toEqual([0, 0]);
      expect(db.prepare("SELECT rowid FROM background_chunk ORDER BY rowid").pluck().all()).toEqual(before);
      expect(db.prepare("SELECT name, kind, mime, size, source, source_url, chunked, origin, length(bytes) AS stored FROM background_media WHERE id = ?").get(id)).toEqual({
        name: "Sea",
        kind: "video",
        mime: "video/mp4",
        size: bytes.length,
        source: "url",
        source_url: "https://cdn.example.com/a.mp4",
        chunked: 1,
        origin: "acme:theme",
        stored: 0,
      });
    });

    it("runs only inside a transaction, and once per transaction", () => {
      const db = database();
      expect(() => withContent(db, () => 1)).toThrow(ContentStoreError);
      expect(() => db.transaction(() => withContent(db, () => withContent(db, () => 1)))()).toThrow(ContentStoreError);
    });

    it("a caller that catches the throw and commits its own transaction commits none of the half-done change", () => {
      const db = database();
      const bytes = mp4(100);
      db.transaction(() => {
        db.prepare("INSERT INTO background_state (id, settings, active_id) VALUES (1, '{}', NULL)").run();
        try {
          withContent(db, (c) => {
            c.upsertStage(stageRow("K", bytes), { bytes });
            throw new Error("late failure");
          });
        } catch {
          // The caller carries on and commits.
        }
      })();
      expect(db.prepare("SELECT count(*) FROM background_state").pluck().get()).toBe(1);
      expect(db.prepare("SELECT count(*) FROM background_stage").pluck().get()).toBe(0);
      expect(db.prepare("SELECT count(*) FROM background_chunk").pluck().get()).toBe(0);
    });

    it("reports a failed check as a ContentInvariantError, not a refusal, and rolls the change back", () => {
      const db = database();
      const bytes = mp4(100);
      setContentCheck(() => {
        throw new Error("planted invariant break");
      });
      try {
        let thrown: unknown;
        try {
          commit(db, (c) => c.upsertStage(stageRow("K", bytes), { bytes }));
        } catch (error) {
          thrown = error;
        }
        expect(thrown).toBeInstanceOf(ContentInvariantError);
        expect(thrown).not.toBeInstanceOf(ContentStoreError);
        expect((thrown as Error).message).toContain("planted invariant break");
      } finally {
        setContentCheck(assertContentInvariant);
      }
      expect(db.prepare("SELECT count(*) FROM background_stage").pluck().get()).toBe(0);
      expect(db.prepare("SELECT count(*) FROM background_chunk").pluck().get()).toBe(0);
    });
  });

  describe("conversion and hashes", () => {
    it("converts an older row: pieces under the hash, the hash recorded, its own column emptied", () => {
      const db = database();
      const bytes = mp4(C + 100);
      const id = insertOlder(db, bytes, null);
      expect(commit(db, (c) => c.convert(id, address(bytes), bytes))).toBe("converted");
      expect(db.prepare("SELECT content_hash, chunked, length(bytes) AS stored FROM background_media WHERE id = ?").get(id)).toEqual({
        content_hash: address(bytes),
        chunked: 1,
        stored: 0,
      });
      expect(readRange(db, lookupMedia(db, id)!, 0, bytes.length - 1)?.equals(bytes)).toBe(true);
      expect(commit(db, (c) => c.convert(id, address(bytes), bytes))).toBe("gone");
      expect(commit(db, (c) => c.convert("f".repeat(24), address(bytes), bytes))).toBe("gone");
    });

    it("records a hash only on an older row, and never changes a chunked row's", () => {
      const db = database();
      const bytes = mp4(100);
      const older = insertOlder(db, bytes, "sha256:" + "0".repeat(64));
      expect(commit(db, (c) => c.recordHash(older, address(bytes)))).toBe("recorded");
      expect(commit(db, (c) => c.recordHash(older, address(bytes)))).toBe("unchanged");
      expect(commit(db, (c) => c.recordHash("f".repeat(24), address(bytes)))).toBe("gone");
      const row = libraryRow(bytes);
      commit(db, (c) => c.insertLibrary(row, { bytes }));
      expect(() => commit(db, (c) => c.recordHash(row.id, address(mp4(101))))).toThrow(ContentStoreError);
    });
  });

  describe("uploads", () => {
    it("checks piece count and lengths against the declared size", () => {
      const pieces = (...lengths: number[]) => lengths.map((length, index) => ({ index, length }));
      const table: Array<[ReturnType<typeof pieces>, number, boolean]> = [
        [pieces(C, C, 5), 2 * C + 5, true],
        [pieces(C), C, true],
        [pieces(7), 7, true],
        [pieces(C, 5), 2 * C + 5, false],
        [pieces(C, C - 1, 5), 2 * C + 4, false],
        [pieces(5, C), C + 5, false],
        [[{ index: 0, length: C }, { index: 2, length: 5 }], C + 5, false],
        [[], 0, false],
      ];
      for (const [lengths, size, expected] of table) {
        expect(uploadChunksMatch(lengths, size), JSON.stringify({ lengths, size })).toBe(expected);
      }
    });

    it("moves a finished upload's pieces row for row, and refuses pieces that do not add up", () => {
      const db = database();
      const bytes = mp4(C + 33);
      const insertUpload = (id: string, parts: Buffer[]) => {
        db.prepare("INSERT INTO background_upload (id, name, mime, expected, received, bytes, started_at) VALUES (?, 'u', 'video/mp4', ?, ?, x'', 0)").run(
          id,
          bytes.length,
          bytes.length,
        );
        parts.forEach((part, index) =>
          db.prepare("INSERT INTO background_upload_chunk (upload_id, chunk_index, bytes) VALUES (?, ?, ?)").run(id, index, part),
        );
      };
      insertUpload("up1", [bytes.subarray(0, C), bytes.subarray(C)]);
      const row = libraryRow(bytes);
      commit(db, (c) => c.insertLibrary(row, { uploadId: "up1" }));
      expect(readRange(db, lookupMedia(db, row.id)!, 0, bytes.length - 1)?.equals(bytes)).toBe(true);

      insertUpload("up2", [bytes.subarray(0, C - 1), bytes.subarray(C - 1)]);
      const other = libraryRow(mp4(C + 34));
      expect(() => commit(db, (c) => c.insertLibrary({ ...other, size: bytes.length }, { uploadId: "up2" }))).toThrow(ContentStoreError);
      expect(lookupMedia(db, other.id)).toBeUndefined();
    });
  });

  describe("startContent", () => {
    it("clears stage BLOBs, unholds held rows without a complete set, and sweeps orphan sets (rows 21, 32, 33)", () => {
      const db = database();
      const kept = mp4(C + 2);
      const orphan = mp4(300);
      const restaged = mp4(301);
      commit(db, (c) => {
        c.upsertStage(stageRow("held", kept), { bytes: kept });
        c.insertLibrary(libraryRow(orphan), { bytes: orphan });
      });
      // What a downgraded build leaves: a removed converted row, a held key
      // re-staged with other content and no pieces, a stage BLOB.
      db.prepare("DELETE FROM background_media").run();
      db.prepare(
        `INSERT INTO background_stage (source_key, asset, content_hash, mime, media_kind, size, bytes, generation, staged_at, held)
         VALUES ('restaged', 'clip', ?, 'video/mp4', 'video', ?, ?, 1, 1, 1)`,
      ).run(address(restaged), restaged.length, restaged);
      expect(startContent(db)).toEqual({ clearedStageBytes: 1, unheld: 1, sweptHashes: 1 });
      expect(held(db, "restaged")).toBe(0);
      expect(held(db, "held")).toBe(1);
      expect(pieces(db, address(kept))).toBe(2);
      expect(pieces(db, address(orphan))).toBe(0);
      expectContentInvariant(db);
      expect(startContent(db)).toEqual({ clearedStageBytes: 0, unheld: 0, sweptHashes: 0 });
    });
  });
});

// ---- The guard: no other writer -------------------------------------------------

const ROOT = join(import.meta.dirname, "..", "..");

/** Named exemptions, each with its reason. Nothing else is exempt. */
const EXEMPT: Record<string, string> = {
  "features/background/content-store.ts": "the store itself",
  "features/migrations.ts": "its SQL creates and migrates these tables",
  "features/migrations-harness.ts": "it seeds and checks the populated fixture",
  "features/background/test-helpers.ts": "a test fixture",
};

/** A table name as SQL may write it: bare, quoted ("", ``, [], ''; escaped in a JS string or not), or schema-qualified. */
const quoted = (name: string) => String.raw`\\?["'\x60\[]?${name}\\?["'\x60\]]?`;
const table = (name: string) => String.raw`(?:${quoted(String.raw`\w+`)}\s*\.\s*)?${quoted(name)}(?!\w)`;
const INSERT = String.raw`\b(?:(?:INSERT|REPLACE)(?:\s+OR\s+\w+)?\s+INTO|DELETE\s+FROM)\s+`;
const UPDATE = String.raw`\bUPDATE(?:\s+OR\s+\w+)?\s+`;
const rule = (source: string) => new RegExp(source, "i");

const RULES: Array<[RegExp, string]> = [
  [/background_chunk/, "names background_chunk"],
  [rule(`(?:${INSERT}|${UPDATE})${table("background_stage")}`), "writes background_stage"],
  [rule(INSERT + table("background_media")), "inserts into or deletes from background_media"],
  [
    rule(UPDATE + table("background_media") + String.raw`\s+SET\s+(?!name\s*=\s*\?\s+WHERE\s+id\s*=\s*\?)`),
    "updates background_media beyond a rename",
  ],
  [rule(String.raw`\bSELECT\b[^;\x60"']*?\bbytes\b[^;\x60"']*?\bFROM\s+` + table("background_media")), "reads background_media.bytes"],
];

/** The rules a source breaks. Exported to the test below only. */
function contentWriters(source: string): string[] {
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

describe("content store guard", () => {
  it("finds no writer of the media tables outside the content store and the named exemptions", () => {
    const found = sources(ROOT)
      .map((path) => relative(ROOT, path))
      .filter((path) => EXEMPT[path] === undefined)
      .flatMap((path) => contentWriters(readFileSync(join(ROOT, path), "utf8")).map((what) => `${path} ${what}`));
    expect(found).toEqual([]);
  });

  it("catches a planted writer of each kind, and lets a rename through", () => {
    const planted = [
      'db.prepare("INSERT OR IGNORE INTO background_chunk VALUES (?, ?, ?)")',
      'db.prepare("UPDATE background_stage SET held = 0")',
      "db.prepare(`DELETE FROM background_stage WHERE source_key = ?`)",
      'db.prepare("INSERT INTO background_media (id) VALUES (?)")',
      'db.prepare("DELETE FROM background_media WHERE id = ?")',
      'db.prepare("UPDATE background_media SET content_hash = ? WHERE id = ?")',
      'db.prepare("UPDATE background_media SET chunked = 1 WHERE id = ?")',
      'db.prepare("SELECT bytes FROM background_media WHERE id = ?")',
      'db.prepare("SELECT length(bytes) AS total, substr(bytes, ?, ?) AS chunk FROM background_media WHERE id = ?")',
      // REPLACE INTO, and names quoted or qualified.
      'db.prepare("REPLACE INTO background_stage (source_key) VALUES (?)")',
      "db.prepare(`replace into background_media (id) VALUES (?)`)",
      'db.prepare(`INSERT INTO "background_stage" (source_key) VALUES (?)`)',
      'db.prepare("DELETE FROM \\"background_media\\" WHERE id = ?")',
      "db.prepare(`UPDATE [background_stage] SET held = 0`)",
      "db.prepare(\"DELETE FROM `background_stage`\")",
      "db.prepare(`UPDATE main.background_media SET chunked = 1 WHERE id = ?`)",
      'db.prepare(`UPDATE "main"."background_media" SET bytes = NULL`)',
      'db.prepare(`SELECT bytes FROM "background_media" WHERE id = ?`)',
    ];
    for (const source of planted) expect(contentWriters(source), source).not.toEqual([]);
    expect(contentWriters('db.prepare("UPDATE background_media SET name = ? WHERE id = ?")')).toEqual([]);
    expect(contentWriters('db.prepare(`UPDATE "background_media" SET name = ? WHERE id = ?`)')).toEqual([]);
    expect(contentWriters('db.prepare("DELETE FROM background_media_archive WHERE id = ?")')).toEqual([]);
    expect(contentWriters('db.prepare("SELECT id, name, size FROM background_media")')).toEqual([]);
  });
});
