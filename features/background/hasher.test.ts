// The background hasher: fills content_hash for library rows an earlier build
// (or an older build after a downgrade) stored without one. Real SQLite with
// the shipped migrations.
import Database from "better-sqlite3";
import { afterEach, describe, expect, it, vi } from "vitest";
import { assetIdentity } from "../contract/digest";
import { MIGRATIONS } from "../migrations";
import { startMediaHasher } from "./hasher";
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
/** Inserts a library row the way an older build does: no content hash. */
function insertUnhashed(db: Database.Database, bytes: Buffer): string {
  rows += 1;
  const id = rows.toString(16).padStart(24, "0");
  db.prepare(
    `INSERT INTO background_media (id, name, kind, mime, size, bytes, source, source_url, created_at)
     VALUES (?, 'clip', 'video', 'video/mp4', ?, ?, 'upload', NULL, ?)`,
  ).run(id, bytes.length, bytes, rows);
  return id;
}

const hashOf = (db: Database.Database, id: string) =>
  (db.prepare("SELECT content_hash FROM background_media WHERE id = ?").get(id) as { content_hash: string | null }).content_hash;

/** The plain fill the hasher is given in these tests: the conditional update. */
const plainFill = (db: Database.Database) =>
  vi.fn((id: string, hash: string) => {
    db.prepare("UPDATE background_media SET content_hash = ? WHERE id = ? AND content_hash IS NULL").run(hash, id);
  });

function start(db: Database.Database, options: Partial<Parameters<typeof startMediaHasher>[0]> = {}) {
  const controller = new AbortController();
  controllers.push(controller);
  const hasher = startMediaHasher({ db, fill: plainFill(db), signal: controller.signal, ...options });
  return { hasher, controller };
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
    const fill = plainFill(db);
    const { hasher } = start(db, { fill });
    await hasher.hashesFor(777);
    expect(fill.mock.calls[0]![0]).toBe(wanted);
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

  it("stops and rejects waiters when recording a hash throws", async () => {
    const db = database();
    insertUnhashed(db, mp4(4000));
    const fill = vi.fn(() => {
      throw new Error("disk full");
    });
    const { hasher } = start(db, { fill });
    await expect(hasher.hashesFor(4000)).rejects.toThrow(/disk full/);
    expect(hasher.stopped).toBe(true);
  });

  it("stops rather than spinning when a recorded hash does not stick", async () => {
    const db = database();
    insertUnhashed(db, mp4(4000));
    const fill = vi.fn();
    const { hasher } = start(db, { fill });
    await expect(hasher.hashesFor()).rejects.toThrow(/was not recorded/);
    expect(fill).toHaveBeenCalledTimes(1);
  });

  it("skips a row removed while it was being hashed", async () => {
    const db = database();
    const id = insertUnhashed(db, mp4(8000));
    const paused = gate();
    const fill = plainFill(db);
    const { hasher } = start(db, { sliceBytes: 1024, pause: paused.pause, fill });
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
});
