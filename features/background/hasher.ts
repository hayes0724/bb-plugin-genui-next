// The background hasher: fills `content_hash` for library rows stored without
// one, by an earlier build or by an older build after a downgrade. Every row
// this build inserts carries its hash already. Server only.
//
// It runs after the feature registers, never before: hashing a full library
// (up to 32 × 64 MiB) takes tens of seconds. Each row is read once (SQLite's
// substr on a BLOB materializes the whole value on every call, so pieces
// would read it again and again), then hashed in slices with a yield
// between them, so the event loop is held for one read, never for the hash.
//
// Dedupe is the only reader that needs every row hashed, and only the rows
// whose size matches; it awaits `hashesFor(size)`.
import { createHash } from "node:crypto";
import type Database from "better-sqlite3";
import type { AppearanceStore, Tx } from "../appearance/store";

const SLICE_BYTES = 4 * 1024 * 1024;

export interface MediaHasherOptions {
  db: Database.Database;
  /**
   * Records one row's hash. The feature passes `recordHash` inside its
   * `change`, so a fill that changes the resolved media commits and signals.
   */
  fill(id: string, hash: string): void;
  /** Stops the hasher; waiting callers are rejected. */
  signal: AbortSignal;
  sliceBytes?: number;
  /** Runs before each slice; the default yields to the event loop. */
  pause?: () => Promise<void>;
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
  const { db, fill, signal } = options;
  const sliceBytes = options.sliceBytes ?? SLICE_BYTES;
  const pause = options.pause ?? yieldOnce;
  const waiters: Waiter[] = [];
  let stopReason: Error | null = null;
  let running = false;

  const pending = (size: number | undefined): boolean =>
    (size === undefined
      ? db.prepare("SELECT 1 FROM background_media WHERE content_hash IS NULL LIMIT 1").get()
      : db.prepare("SELECT 1 FROM background_media WHERE content_hash IS NULL AND size = ? LIMIT 1").get(size)) !== undefined;

  /** The next row to hash: one of a size someone waits for, else the oldest. */
  function next(): { id: string; size: number } | undefined {
    for (const waiter of waiters) {
      if (waiter.size === undefined) continue;
      const row = db
        .prepare("SELECT id, size FROM background_media WHERE content_hash IS NULL AND size = ? ORDER BY rowid LIMIT 1")
        .get(waiter.size) as { id: string; size: number } | undefined;
      if (row !== undefined) return row;
    }
    return db
      .prepare("SELECT id, size FROM background_media WHERE content_hash IS NULL ORDER BY rowid LIMIT 1")
      .get() as { id: string; size: number } | undefined;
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

  async function hashRow(id: string): Promise<string | null> {
    const bytes = db.prepare("SELECT bytes FROM background_media WHERE id = ?").pluck().get(id) as Buffer | undefined;
    if (bytes === undefined) return null;
    const hash = createHash("sha256");
    for (let offset = 0; offset < bytes.length; offset += sliceBytes) {
      await pause();
      if (stopReason !== null) return null;
      hash.update(bytes.subarray(offset, offset + sliceBytes));
    }
    return `sha256:${hash.digest("hex")}`;
  }

  async function run(): Promise<void> {
    running = true;
    try {
      for (;;) {
        // Yield before choosing, so a size someone asks for meanwhile goes first.
        await pause();
        if (stopReason !== null) return;
        settle();
        const row = next();
        if (row === undefined) return;
        const hash = await hashRow(row.id);
        if (stopReason !== null) return;
        if (hash === null) continue;
        fill(row.id, hash);
        const after = db.prepare("SELECT content_hash FROM background_media WHERE id = ?").get(row.id) as
          | { content_hash: string | null }
          | undefined;
        if (after !== undefined && after.content_hash === null) {
          throw new Error(`The hash of background ${row.id} was not recorded.`);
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
 * Records a filled hash inside the feature's `change` transaction. A filled
 * hash can make a content address resolve where it did not (an older build
 * stored the same bytes as a theme names), so when the resolved media differs
 * it bumps `seq`: the legacy copy is rewritten and clients are signalled.
 */
export function recordHash(
  db: Database.Database,
  store: AppearanceStore,
  tx: Tx,
  input: { id: string; hash: string; path: string },
): void {
  const resolved = () => store.read((view) => view.values[input.path] ?? null);
  const before = resolved();
  const result = db
    .prepare("UPDATE background_media SET content_hash = ? WHERE id = ? AND content_hash IS NULL")
    .run(input.hash, input.id);
  if (result.changes === 0) return;
  if (resolved() !== before) tx.bumpSeq();
}
