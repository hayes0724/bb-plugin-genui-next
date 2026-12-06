// The background hasher: for every library row still in the older layout
// (bytes in its own column, from an earlier build or an older build after a
// downgrade), it records the row's content hash and moves its bytes into the
// content store (content-store.ts). Every row this build inserts is already
// hashed and stored in pieces. Server only.
//
// It runs after the feature registers, never before: converting a full
// library (up to 32 × 64 MiB) takes tens of seconds. Each row is read once
// (SQLite's substr on a BLOB materializes the whole value on every call, so
// pieces would read it again and again), then hashed in slices with a yield
// between them, so the event loop is held for one read and one commit per
// row, never for the hash.
//
// Its two duties are kept apart:
//
// - Recording hashes is what dedupe depends on, through `hashesFor(size)`.
//   Only a failure to record a hash stops the hasher.
// - Converting a row is an optimization. A conversion that fails (a full
//   disk) is logged and the row skipped for this process; an unhashed row
//   then has its hash recorded alone, and keeps serving from its column.
//
// The bytes are the truth: a stored hash that does not match them is
// replaced, so a theme can never dedupe to different bytes. The test that
// holds conversion to the migration rule (no byte lost) is the populated
// upgrade in features/migrations.test.ts, "converts the populated library to
// pieces and serves every seeded row's bytes before, after and across a
// restart".
import { createHash } from "node:crypto";
import type Database from "better-sqlite3";
import type { Tx } from "../appearance/store";
import type { ContentAddress } from "./content";
import { ContentInvariantError, readLegacy, startContent, withContent } from "./content-store";

const SLICE_BYTES = 4 * 1024 * 1024;

/** One commit the hasher asks for: convert the row (bytes given), or record its hash only (bytes null). */
export interface HasherCommit {
  id: string;
  hash: ContentAddress;
  bytes: Buffer | null;
}

export interface MediaHasherOptions {
  db: Database.Database;
  /**
   * Commits one row. The feature passes `commitRow` inside its `change`, so a
   * commit that changes the resolved media bumps `seq` and signals.
   */
  commit(input: HasherCommit): void;
  /** Stops the hasher; waiting callers are rejected. */
  signal: AbortSignal;
  sliceBytes?: number;
  /** Runs before each slice; the default yields to the event loop. */
  pause?: () => Promise<void>;
  /** Where skipped rows, corrected hashes and repairs are reported. */
  log?: (message: string) => void;
  /**
   * Runs once after a pass that converted rows, to give back the WAL's
   * high-water mark (about one row); returns false when it was busy. A busy
   * or failed checkpoint stays owed, and the next pass runs it even if that
   * pass converts nothing. Default: `wal_checkpoint(TRUNCATE)`, which can
   * wait up to the busy timeout if another connection reads.
   */
  checkpoint?: () => boolean;
}

export interface MediaHasher {
  /**
   * Resolves once no unhashed row of `size` bytes remains (any size when
   * omitted), hashing those rows first. Rejects once the hasher has stopped,
   * and at once when called after it stopped.
   */
  hashesFor(size?: number): Promise<void>;
  readonly stopped: boolean;
}

interface Waiter {
  size: number | undefined;
  resolve(): void;
  reject(error: Error): void;
}

const yieldOnce = () => new Promise<void>((resolve) => setImmediate(resolve));

export function startMediaHasher(options: MediaHasherOptions): MediaHasher {
  const { db, commit, signal } = options;
  const sliceBytes = options.sliceBytes ?? SLICE_BYTES;
  const pause = options.pause ?? yieldOnce;
  const log = options.log ?? ((message: string) => console.warn(`[genui-next] ${message}`));
  const checkpoint =
    options.checkpoint ??
    (() => {
      const [result] = db.pragma("wal_checkpoint(TRUNCATE)") as Array<{ busy: number }>;
      return result === undefined || result.busy === 0;
    });
  const waiters: Waiter[] = [];
  /** Rows whose conversion failed in this process: hashed, left in the older layout. */
  const skipped = new Set<string>();
  let stopReason: Error | null = null;
  let running = false;
  let started = false;
  /** Rows converted since the last checkpoint that completed. */
  let converted = 0;

  const pending = (size: number | undefined): boolean =>
    (size === undefined
      ? db.prepare("SELECT 1 FROM background_media WHERE content_hash IS NULL LIMIT 1").get()
      : db.prepare("SELECT 1 FROM background_media WHERE content_hash IS NULL AND size = ? LIMIT 1").get(size)) !== undefined;

  /** The next older-layout row: an unhashed one of a size someone waits for, else an unhashed one, else any. */
  function next(): { id: string; content_hash: string | null } | undefined {
    const notSkipped = JSON.stringify([...skipped]);
    const candidates = `FROM background_media WHERE chunked IS NULL AND id NOT IN (SELECT value FROM json_each(?))`;
    for (const waiter of waiters) {
      if (waiter.size === undefined) continue;
      const row = db
        .prepare(`SELECT id, content_hash ${candidates} AND content_hash IS NULL AND size = ? ORDER BY rowid LIMIT 1`)
        .get(notSkipped, waiter.size) as { id: string; content_hash: string | null } | undefined;
      if (row !== undefined) return row;
    }
    return db
      .prepare(`SELECT id, content_hash ${candidates} ORDER BY content_hash IS NOT NULL, rowid LIMIT 1`)
      .get(notSkipped) as { id: string; content_hash: string | null } | undefined;
  }

  function settle(): void {
    for (const waiter of [...waiters]) {
      if (!pending(waiter.size)) {
        waiters.splice(waiters.indexOf(waiter), 1);
        waiter.resolve();
      }
    }
  }

  function stop(reason: Error): void {
    if (stopReason !== null) return;
    stopReason = reason;
    for (const waiter of waiters.splice(0)) waiter.reject(reason);
  }

  const stoppedError = () => new Error("The media hasher has stopped.");
  signal.addEventListener("abort", () => stop(stoppedError()), { once: true });
  if (signal.aborted) stop(stoppedError());

  async function hashOf(bytes: Buffer): Promise<ContentAddress | null> {
    const hash = createHash("sha256");
    for (let offset = 0; offset < bytes.length; offset += sliceBytes) {
      await pause();
      if (stopReason !== null) return null;
      hash.update(bytes.subarray(offset, offset + sliceBytes));
    }
    return `sha256:${hash.digest("hex")}`;
  }

  const hashStored = (id: string) =>
    db.prepare("SELECT content_hash, chunked FROM background_media WHERE id = ?").get(id) as
      | { content_hash: string | null; chunked: number | null }
      | undefined;

  /** One row: convert it; if that fails, skip it and record its hash alone when it needs one. */
  function handle(row: { id: string; content_hash: string | null }, bytes: Buffer, hash: ContentAddress): void {
    const needsHash = row.content_hash !== hash;
    if (row.content_hash !== null && needsHash) {
      log(`Background ${row.id} had a content hash that did not match its bytes: ${row.content_hash} → ${hash}.`);
    }
    try {
      commit({ id: row.id, hash, bytes });
    } catch (error) {
      // A broken invariant is a bug, not a failed conversion: stop (run's catch).
      if (error instanceof ContentInvariantError) throw error;
      skipped.add(row.id);
      log(`Background ${row.id} stays in its own column for now: ${error instanceof Error ? error.message : String(error)}`);
      // A throw here stops the hasher (run's catch): recording hashes is what dedupe waits for.
      if (needsHash) commit({ id: row.id, hash, bytes: null });
      return;
    }
    const after = hashStored(row.id);
    if (after === undefined) return;
    if (after.content_hash !== hash) throw new Error(`The hash of background ${row.id} was not recorded.`);
    if (after.chunked === 1) {
      converted += 1;
    } else {
      // The commit succeeded without converting: skip the row, or the loop would pick it again.
      skipped.add(row.id);
      log(`Background ${row.id} was not converted; it stays in its own column for now.`);
    }
  }

  async function run(): Promise<void> {
    running = true;
    try {
      if (!started) {
        started = true;
        const repaired = startContent(db);
        if (repaired.clearedStageBytes + repaired.unheld + repaired.sweptHashes > 0) {
          log(
            `Repaired stored backgrounds: cleared ${repaired.clearedStageBytes} stage copies, released ${repaired.unheld} incomplete stage holds, removed ${repaired.sweptHashes} unused pieces sets.`,
          );
        }
      }
      for (;;) {
        // Yield before choosing, so a size someone asks for meanwhile goes first.
        await pause();
        if (stopReason !== null) return;
        settle();
        const row = next();
        if (row === undefined) break;
        const bytes = readLegacy(db, row.id);
        if (bytes === undefined) continue;
        const hash = await hashOf(bytes);
        if (stopReason !== null) return;
        if (hash === null) continue;
        handle(row, bytes, hash);
      }
      if (converted > 0) {
        try {
          if (checkpoint()) converted = 0;
          else log("The WAL checkpoint after converting backgrounds was busy; the WAL file keeps its size until a later pass checkpoints it.");
        } catch (error) {
          log(`The WAL checkpoint after converting backgrounds failed: ${error instanceof Error ? error.message : String(error)}`);
        }
      }
    } catch (error) {
      stop(error instanceof Error ? error : new Error(String(error)));
    } finally {
      running = false;
      if (stopReason === null) settle();
    }
  }

  function kick(): void {
    if (!running && stopReason === null) void run();
  }

  kick();

  return {
    hashesFor(size?: number): Promise<void> {
      if (stopReason !== null) return Promise.reject(stopReason);
      if (!pending(size)) return Promise.resolve();
      return new Promise<void>((resolve, reject) => {
        waiters.push({ size, resolve, reject });
        kick();
      });
    },
    get stopped() {
      return stopReason !== null;
    },
  };
}

/**
 * Commits one hasher row inside the feature's `change` transaction: the
 * conversion, or the hash alone. A recorded hash can make a content address
 * resolve where it did not (an older build stored the same bytes a theme
 * names), so when the resolved media differs it bumps `seq`: the legacy copy
 * is rewritten and clients are signalled.
 */
export function commitRow(db: Database.Database, tx: Tx, input: HasherCommit & { path: string }): void {
  const resolved = () => tx.read().values[input.path] ?? null;
  const before = resolved();
  withContent(db, (c) => (input.bytes === null ? c.recordHash(input.id, input.hash) : c.convert(input.id, input.hash, input.bytes)));
  if (resolved() !== before) tx.bumpSeq();
}
