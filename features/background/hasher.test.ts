// The background hasher: fills content_hash for library rows an earlier build
// (or an older build after a downgrade) stored without one, and moves every
// such row's bytes into the content store. Real SQLite with the shipped
// migrations.
import Database from "better-sqlite3";
import { afterEach, describe, expect, it, vi } from "vitest";
import { assetIdentity } from "../contract/digest";
import { MIGRATIONS } from "../migrations";
import { expectContentInvariant } from "./content-invariant.fixture";
import { assertContentInvariant } from "./content-invariant.fixture";
import { ContentInvariantError, lookupMedia, readRange, setContentCheck, withContent } from "./content-store";
import { startMediaHasher, type HasherCommit } from "./hasher";
import { mp4, png } from "./test-helpers";

const opened: Database.Database[] = [];
const controllers: AbortController[] = [];
afterEach(() => {
  controllers.splice(0).forEach((controller) => controller.abort());
  opened.splice(0).forEach((db) => db.close());
});

function database(): Database.Database {
  const db = new Database(":memory:");
  opened.push(db);
  for (const statement of MIGRATIONS) db.exec(statement);
  return db;
}

let rows = 0;
/** Inserts a library row the way an older build does: bytes in its own column, no content hash. */
function insertUnhashed(db: Database.Database, bytes: Buffer): string {
  return insertOlder(db, bytes, null);
}

/** An older-layout row with a stored hash (the previous build's insert), right or wrong. */
function insertOlder(db: Database.Database, bytes: Buffer, hash: string | null = assetIdentity(bytes)): string {
  rows += 1;
  const id = rows.toString(16).padStart(24, "0");
  db.prepare(
    `INSERT INTO background_media (id, name, kind, mime, size, bytes, source, source_url, created_at, content_hash)
     VALUES (?, 'clip', 'video', 'video/mp4', ?, ?, 'upload', NULL, ?, ?)`,
  ).run(id, bytes.length, bytes, rows, hash);
  return id;
}

const layoutOf = (db: Database.Database, id: string) =>
  db.prepare("SELECT chunked, length(bytes) AS stored FROM background_media WHERE id = ?").get(id) as { chunked: number | null; stored: number };

const served = (db: Database.Database, id: string) => {
  const row = lookupMedia(db, id)!;
  return readRange(db, row, 0, row.size - 1);
};

const hashOf = (db: Database.Database, id: string) =>
  (db.prepare("SELECT content_hash FROM background_media WHERE id = ?").get(id) as { content_hash: string | null }).content_hash;

/** The plain commit the hasher is given in these tests: the store's calls in a transaction, without the resolution check. */
const plainCommit = (db: Database.Database) =>
  vi.fn((input: HasherCommit) => {
    db.transaction(() =>
      withContent(db, (c) => (input.bytes === null ? c.recordHash(input.id, input.hash) : c.convert(input.id, input.hash, input.bytes))),
    )();
  });

function start(db: Database.Database, options: Partial<Parameters<typeof startMediaHasher>[0]> = {}) {
  const controller = new AbortController();
  controllers.push(controller);
  const log = vi.fn();
  const hasher = startMediaHasher({ db, commit: plainCommit(db), signal: controller.signal, log, checkpoint: vi.fn(() => true), ...options });
  return { hasher, controller, log };
}

/** A pause the test releases by hand, so a row can be caught mid-hash. */
function gate() {
  const waiting: Array<() => void> = [];
  return {
    pause: () => new Promise<void>((resolve) => waiting.push(resolve)),
    get waiting() {
      return waiting.length;
    },
    releaseAll() {
      waiting.splice(0).forEach((resolve) => resolve());
    },
  };
}

describe("media hasher", () => {
  it("fills every unhashed row with the asset identity of its bytes", async () => {
    const db = database();
    const a = mp4(5000);
    const b = png(900);
    const ids = [insertUnhashed(db, a), insertUnhashed(db, b)];
    const { hasher } = start(db);
    await hasher.hashesFor();
    expect(ids.map((id) => hashOf(db, id))).toEqual([assetIdentity(a), assetIdentity(b)]);
  });

  it("hashes a row in slices and yields between them", async () => {
    const db = database();
    const bytes = mp4(10_000);
    const id = insertUnhashed(db, bytes);
    const pause = vi.fn(() => new Promise<void>((resolve) => setImmediate(resolve)));
    const { hasher } = start(db, { sliceBytes: 4096, pause });
    await hasher.hashesFor();
    expect(hashOf(db, id)).toBe(assetIdentity(bytes));
    // 10 000 bytes in 4096-byte slices: three slices, a pause before each.
    expect(pause.mock.calls.length).toBeGreaterThanOrEqual(3);
  });

  it("hashes the rows of a requested size first, and resolves once none of that size remain", async () => {
    const db = database();
    const others = [insertUnhashed(db, mp4(3000)), insertUnhashed(db, mp4(3001))];
    const wanted = insertUnhashed(db, png(777));
    const commit = plainCommit(db);
    const { hasher } = start(db, { commit });
    await hasher.hashesFor(777);
    expect(commit.mock.calls[0]![0].id).toBe(wanted);
    expect(hashOf(db, wanted)).not.toBeNull();
    await hasher.hashesFor();
    expect(others.map((id) => hashOf(db, id))).not.toContain(null);
  });

  it("resolves at once when no unhashed row has that size", async () => {
    const db = database();
    insertUnhashed(db, mp4(3000));
    const paused = gate();
    const { hasher } = start(db, { pause: paused.pause });
    await expect(hasher.hashesFor(1234)).resolves.toBeUndefined();
    paused.releaseAll();
  });

  it("rejects a waiting hashesFor when the hasher stops, instead of hanging", async () => {
    const db = database();
    insertUnhashed(db, mp4(9000));
    const paused = gate();
    const { hasher, controller } = start(db, { sliceBytes: 1024, pause: paused.pause });
    const waiting = hasher.hashesFor(9000);
    await vi.waitFor(() => expect(paused.waiting).toBe(1));
    controller.abort();
    paused.releaseAll();
    await expect(waiting).rejects.toThrow(/stopped/);
    expect(hasher.stopped).toBe(true);
  });

  it("rejects at once after it has stopped", async () => {
    const db = database();
    const { hasher, controller } = start(db);
    await hasher.hashesFor();
    controller.abort();
    await expect(hasher.hashesFor(10)).rejects.toThrow(/stopped/);
  });

  it("row 30: stops and rejects waiters when both the conversion and the hash-only record throw", async () => {
    const db = database();
    insertUnhashed(db, mp4(4000));
    const commit = vi.fn((_input: HasherCommit) => {
      throw new Error("disk full");
    });
    const { hasher } = start(db, { commit });
    await expect(hasher.hashesFor(4000)).rejects.toThrow(/disk full/);
    expect(hasher.stopped).toBe(true);
    expect(commit.mock.calls.map(([input]) => input.bytes === null)).toEqual([false, true]);
  });

  it("stops rather than spinning when a recorded hash does not stick", async () => {
    const db = database();
    insertUnhashed(db, mp4(4000));
    const commit = vi.fn((_input: HasherCommit) => {});
    const { hasher } = start(db, { commit });
    await expect(hasher.hashesFor()).rejects.toThrow(/was not recorded/);
    expect(commit).toHaveBeenCalledTimes(1);
  });

  it("skips a row removed while it was being hashed", async () => {
    const db = database();
    const id = insertUnhashed(db, mp4(8000));
    const paused = gate();
    const { hasher } = start(db, { sliceBytes: 1024, pause: paused.pause });
    const done = hasher.hashesFor();
    await vi.waitFor(() => expect(paused.waiting).toBe(1));
    db.prepare("DELETE FROM background_media WHERE id = ?").run(id);
    for (let round = 0; round < 20 && !hasher.stopped; round += 1) {
      paused.releaseAll();
      await new Promise((resolve) => setImmediate(resolve));
    }
    paused.releaseAll();
    await expect(done).resolves.toBeUndefined();
    expect(hasher.stopped).toBe(false);
  });

  it("hashes a row an older build adds later, when a caller asks for its size", async () => {
    const db = database();
    const { hasher } = start(db);
    await hasher.hashesFor();
    const bytes = png(321);
    const id = insertUnhashed(db, bytes);
    await hasher.hashesFor(321);
    expect(hashOf(db, id)).toBe(assetIdentity(bytes));
  });

  describe("conversion to the content store", () => {
    it("moves every older row's bytes into pieces, hashed or not, and serves the same bytes", async () => {
      const db = database();
      const a = mp4(3 * 1024 * 1024 + 5);
      const b = png(900);
      const ids = [insertUnhashed(db, a), insertOlder(db, b)];
      const { hasher } = start(db);
      await hasher.hashesFor();
      await vi.waitFor(() => expect(layoutOf(db, ids[1]!).chunked).toBe(1));
      expect(ids.map((id) => layoutOf(db, id))).toEqual([
        { chunked: 1, stored: 0 },
        { chunked: 1, stored: 0 },
      ]);
      expect(served(db, ids[0]!)?.equals(a)).toBe(true);
      expect(served(db, ids[1]!)?.equals(b)).toBe(true);
      expect(hashOf(db, ids[0]!)).toBe(assetIdentity(a));
      expectContentInvariant(db);
    });

    it("rows 16, 31: unhashed rows go first, and hashesFor resolves while hashed older rows still wait", async () => {
      const db = database();
      const hashed = insertOlder(db, mp4(3000));
      const unhashed = insertUnhashed(db, mp4(3001));
      const paused = gate();
      const commit = plainCommit(db);
      const { hasher } = start(db, { commit, pause: paused.pause });
      const waiting = hasher.hashesFor();
      for (let round = 0; round < 50 && commit.mock.calls.length === 0; round += 1) {
        paused.releaseAll();
        await new Promise((resolve) => setImmediate(resolve));
      }
      expect(commit.mock.calls[0]![0].id).toBe(unhashed);
      paused.releaseAll();
      await expect(waiting).resolves.toBeUndefined();
      expect(layoutOf(db, hashed).chunked).toBeNull();
      for (let round = 0; round < 50 && layoutOf(db, hashed).chunked === null; round += 1) {
        paused.releaseAll();
        await new Promise((resolve) => setImmediate(resolve));
      }
      expect(layoutOf(db, hashed).chunked).toBe(1);
    });

    it("row 17: replaces a stored hash that does not match the bytes, logs old and new, then converts", async () => {
      const db = database();
      const bytes = mp4(5000);
      const wrong = `sha256:${"0".repeat(64)}`;
      const id = insertOlder(db, bytes, wrong);
      const { hasher, log } = start(db);
      await hasher.hashesFor();
      await vi.waitFor(() => expect(layoutOf(db, id).chunked).toBe(1));
      expect(hashOf(db, id)).toBe(assetIdentity(bytes));
      expect(log.mock.calls.flat().join("\n")).toContain(`${wrong} → ${assetIdentity(bytes)}`);
      expect(served(db, id)?.equals(bytes)).toBe(true);
    });

    it("row 28: a conversion that runs out of space skips the hashed row; imports carry on and it serves its BLOB", async () => {
      const db = database();
      const bytes = mp4(3 * 1024 * 1024);
      const id = insertOlder(db, bytes);
      // A real SQLITE_FULL: room for a few pages, not for 3 MiB of pieces.
      const pages = db.pragma("page_count", { simple: true }) as number;
      db.pragma(`max_page_count = ${pages + 8}`);
      const commit = plainCommit(db);
      const { hasher, log } = start(db, { commit });
      await expect(hasher.hashesFor(bytes.length)).resolves.toBeUndefined();
      await vi.waitFor(() => expect(log.mock.calls.flat().join("\n")).toMatch(/full/i));
      expect(hasher.stopped).toBe(false);
      expect(commit).toHaveBeenCalledTimes(1);
      expect(layoutOf(db, id).chunked).toBeNull();
      expect(served(db, id)?.equals(bytes)).toBe(true);
      expect(db.prepare("SELECT count(*) FROM background_chunk").pluck().get()).toBe(0);
      // Skipped for this process: a later pass does not pick it again.
      await expect(hasher.hashesFor()).resolves.toBeUndefined();
      expect(commit).toHaveBeenCalledTimes(1);
    });

    it("row 29: a conversion that throws on an unhashed row falls back to recording the hash only", async () => {
      const db = database();
      const bytes = mp4(4000);
      const id = insertUnhashed(db, bytes);
      const plain = plainCommit(db);
      const commit = vi.fn((input: HasherCommit) => {
        if (input.bytes !== null) throw new Error("SQLITE_FULL: database or disk is full");
        plain(input);
      });
      const { hasher } = start(db, { commit });
      await expect(hasher.hashesFor(4000)).resolves.toBeUndefined();
      expect(hasher.stopped).toBe(false);
      expect(hashOf(db, id)).toBe(assetIdentity(bytes));
      expect(layoutOf(db, id).chunked).toBeNull();
      expect(served(db, id)?.equals(bytes)).toBe(true);
      expect(commit.mock.calls.map(([input]) => input.bytes === null)).toEqual([false, true]);
    });

    it("row 21: repairs what a downgraded build left before the first pick", async () => {
      const db = database();
      const orphan = mp4(300);
      db.prepare("INSERT INTO background_chunk (content_hash, chunk_index, bytes) VALUES (?, 0, ?)").run(assetIdentity(orphan), orphan);
      db.prepare(
        `INSERT INTO background_stage (source_key, asset, content_hash, mime, media_kind, size, bytes, generation, staged_at)
         VALUES ('k', 'clip', ?, 'video/mp4', 'video', ?, ?, 1, 1)`,
      ).run(assetIdentity(orphan), orphan.length, orphan);
      const { hasher, log } = start(db);
      await hasher.hashesFor();
      expect(db.prepare("SELECT count(*) FROM background_chunk").pluck().get()).toBe(0);
      expect(db.prepare("SELECT bytes FROM background_stage").pluck().get()).toBeNull();
      expect(log.mock.calls.flat().join("\n")).toMatch(/1 stage cop/);
      expectContentInvariant(db);
    });

    it("runs one WAL checkpoint after a pass that converted rows, and none after a pass that did not", async () => {
      const db = database();
      const checkpoint = vi.fn(() => true);
      const { hasher } = start(db, { checkpoint });
      await hasher.hashesFor();
      await new Promise((resolve) => setImmediate(resolve));
      expect(checkpoint).not.toHaveBeenCalled();

      insertOlder(db, mp4(2000));
      insertOlder(db, mp4(2001));
      const second = start(db, { checkpoint });
      await second.hasher.hashesFor();
      await vi.waitFor(() => expect(checkpoint).toHaveBeenCalledTimes(1));
      await new Promise((resolve) => setImmediate(resolve));
      expect(checkpoint).toHaveBeenCalledTimes(1);
    });

    it("keeps a busy checkpoint owed: the next pass runs it even when that pass converts nothing", async () => {
      const db = database();
      insertOlder(db, mp4(2000));
      const checkpoint = vi.fn().mockReturnValueOnce(false).mockReturnValue(true);
      const plain = plainCommit(db);
      // Conversions of 3000-byte rows fail, so the later passes convert nothing.
      const commit = vi.fn((input: HasherCommit) => {
        if (input.bytes !== null && input.bytes.length === 3000) throw new Error("SQLITE_FULL: database or disk is full");
        plain(input);
      });
      const { hasher, log } = start(db, { checkpoint, commit });
      await hasher.hashesFor();
      await vi.waitFor(() => expect(checkpoint).toHaveBeenCalledTimes(1));
      expect(log.mock.calls.flat().join("\n")).toMatch(/checkpoint .* was busy; the WAL file keeps its size until a later pass checkpoints it/);

      insertUnhashed(db, mp4(3000));
      await hasher.hashesFor(3000);
      await vi.waitFor(() => expect(checkpoint).toHaveBeenCalledTimes(2));

      // Paid: a third pass that converts nothing runs no checkpoint.
      insertUnhashed(db, mp4(3000));
      await hasher.hashesFor(3000);
      await new Promise((resolve) => setImmediate(resolve));
      expect(checkpoint).toHaveBeenCalledTimes(2);
    });

    it("skips and logs a row whose commit succeeds without converting it, so the loop moves on", async () => {
      const db = database();
      const bytes = mp4(2500);
      const id = insertUnhashed(db, bytes);
      // A commit that records the hash and ignores the bytes.
      const commit = vi.fn((input: HasherCommit) => {
        db.transaction(() => withContent(db, (c) => c.recordHash(input.id, input.hash)))();
      });
      const { hasher, log } = start(db, { commit });
      await expect(hasher.hashesFor()).resolves.toBeUndefined();
      await vi.waitFor(() => expect(log.mock.calls.flat().join("\n")).toContain(`Background ${id} was not converted`));
      expect(hasher.stopped).toBe(false);
      expect(hashOf(db, id)).toBe(assetIdentity(bytes));
      expect(layoutOf(db, id).chunked).toBeNull();
      // Not picked again in this process.
      await expect(hasher.hashesFor()).resolves.toBeUndefined();
      await new Promise((resolve) => setImmediate(resolve));
      expect(commit).toHaveBeenCalledTimes(1);
    });

    it("refuses to convert a row whose bytes do not match its size: logged, hashed, kept in its column", async () => {
      const db = database();
      const bytes = mp4(4000);
      const id = insertUnhashed(db, bytes);
      db.prepare("UPDATE background_media SET size = 4001 WHERE id = ?").run(id);
      const commit = plainCommit(db);
      const { hasher, log } = start(db, { commit });
      await expect(hasher.hashesFor(4001)).resolves.toBeUndefined();
      expect(log.mock.calls.flat().join("\n")).toContain(`The bytes read for ${id} do not match its size.`);
      expect(hasher.stopped).toBe(false);
      expect(commit.mock.calls.map(([input]) => input.bytes === null)).toEqual([false, true]);
      expect(hashOf(db, id)).toBe(assetIdentity(bytes));
      expect(layoutOf(db, id)).toEqual({ chunked: null, stored: 4000 });
      expect(db.prepare("SELECT count(*) FROM background_chunk").pluck().get()).toBe(0);
    });

    it("stops on a broken store invariant instead of skipping the row as a failed conversion", async () => {
      const db = database();
      const id = insertUnhashed(db, mp4(2200));
      const broken = new Set<string>();
      setContentCheck((_db, touched) => {
        for (const hash of touched) broken.add(hash);
        throw new Error("planted invariant break");
      });
      try {
        const commit = plainCommit(db);
        const { hasher } = start(db, { commit });
        await expect(hasher.hashesFor()).rejects.toBeInstanceOf(ContentInvariantError);
        expect(hasher.stopped).toBe(true);
        // No hash-only fallback after a broken invariant, and nothing committed.
        expect(commit).toHaveBeenCalledTimes(1);
        expect(broken.size).toBe(1);
        expect(layoutOf(db, id).chunked).toBeNull();
        expect(hashOf(db, id)).toBeNull();
      } finally {
        setContentCheck(assertContentInvariant);
      }
    });
  });
});
