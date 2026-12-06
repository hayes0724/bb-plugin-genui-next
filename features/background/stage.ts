// Staging a theme's clip: its bytes go into background_stage under the
// run's claim, and nothing else. Staging never writes the library, the
// selection or any appearance table; a staged clip becomes a library entry
// only inside a publish that passed its generation check (promote.ts), so a
// superseded import can never activate its entry. Server only.
//
// A packaged file is read only when both its canonical path and the path of
// the descriptor actually opened lie inside the supplier's canonical root,
// and it is a regular file within the size cap. A URL goes through
// downloadMedia's guards (every hop's host, redirects, size, timeout). Both
// are sniffed; the name and the remote type never decide.
import { constants, readlinkSync } from "node:fs";
import { open, realpath, stat, type FileHandle } from "node:fs/promises";
import { resolve, sep } from "node:path";
import type Database from "better-sqlite3";
import type { ActivationAsset, AppearanceStore } from "../appearance/store";
import { assetIdentity, canonicalJson, failureIdentity } from "../contract/digest";
import type { ContentAddress, FailureCode, FailureMarker, StageSource } from "./content";
import { downloadMedia, type LookupFn } from "./download";
import type { MediaHasher } from "./hasher";
import { SNIFF_BYTES, sniffMedia } from "./media";
import { BackgroundError, MAX_MEDIA_BYTES, type BackgroundErrorReason } from "./model";
import type { PresetClip } from "./preset";

const MiB = 1024 * 1024;

/** Staged bytes and memo rows allowed per asset kind. Fonts add their own entry. */
export const STAGE_QUOTA = {
  clip: { bytes: 128 * MiB, memoRows: 256 },
} as const satisfies Record<string, { bytes: number; memoRows: number }>;
export type StageQuota = Record<keyof typeof STAGE_QUOTA, { bytes: number; memoRows: number }>;

export type StageOutcome =
  | { ok: true; content: ContentAddress; source: StageSource; mime: string; size: number; via: "library" | "stage" | "fetched" }
  | { ok: false; code: "superseded" }
  | { ok: false; code: FailureCode; source: StageSource; message: string };

export interface StageRequest {
  /** From `store.claim`. */
  generation: number;
  supplier: { pluginId: string; version: string; rootDir: string };
  /** Already valid against the clip schema (preset.ts). */
  clip: PresetClip;
  /** Retry and Reset to theme: ignore the memo and read the source again. */
  refetch?: boolean;
  /** The run's signal; an abort is thrown, not reported as a failure. */
  signal: AbortSignal;
}

export interface StagerDeps {
  db: Database.Database;
  store: Pick<AppearanceStore, "underClaim">;
  hasher: Pick<MediaHasher, "hashesFor">;
  download?: { fetch?: typeof fetch; lookup?: LookupFn; timeoutMs?: number };
  now?: () => number;
  quota?: StageQuota;
  /** Test seam: runs between the path check and the open. */
  beforeOpen?: (real: string) => void | Promise<void>;
  /** Test seam: runs between a packaged file's size check and its read. */
  beforeRead?: () => void | Promise<void>;
  /** The path of an open descriptor, or null where it cannot be read. Default: /proc/self/fd. */
  openedPath?: (fd: number) => string | null;
}

/** What one stage commit decided. */
type Commit =
  | { kind: "staged"; via: "library" | "stage" | "fetched" }
  | { kind: "reread"; cause: "backfill" | "premise" }
  | { kind: "stage_full" };

interface Read {
  /** The source key: supplier, version, asset kind, location, and a file's stamp. */
  key: string;
  content: ContentAddress;
  mime: string;
  kind: string;
  size: number;
  /** Null when the memo answered and no bytes were read. */
  bytes: Buffer | null;
}

class StageFailure extends Error {
  constructor(
    readonly code: FailureCode,
    message: string,
  ) {
    super(message);
  }
}

const DOWNLOAD_CODES: Partial<Record<BackgroundErrorReason, FailureCode>> = {
  invalid_url: "invalid_url",
  blocked_host: "blocked",
  too_large: "too_large",
  unsupported_type: "unsupported_type",
  timeout: "unavailable",
  fetch_failed: "unavailable",
};

function procPath(fd: number): string | null {
  try {
    return readlinkSync(`/proc/self/fd/${fd}`);
  } catch {
    return null;
  }
}

const errorCode = (error: unknown) => (error as NodeJS.ErrnoException | undefined)?.code;

/** The preset layer's value and the digest identity for a stage outcome. */
export function presetEntry(outcome: Exclude<StageOutcome, { code: "superseded" }>): {
  value: ContentAddress | FailureMarker;
  identity: string;
  /** For a failure, what the activation records; a content outcome is recorded by the promotion. */
  asset?: ActivationAsset;
} {
  if (outcome.ok) return { value: outcome.content, identity: outcome.content };
  const identity = failureIdentity(outcome.code, outcome.source);
  return {
    value: { failed: outcome.code, source: outcome.source },
    identity,
    asset: { source: outcome.source, identity, outcome: outcome.code },
  };
}

export function createStager(deps: StagerDeps) {
  const { db, store, hasher } = deps;
  const now = deps.now ?? Date.now;
  const quota = deps.quota ?? STAGE_QUOTA;
  const openedPath = deps.openedPath ?? procPath;
  const asset = "clip" as const;

  const inLibrary = (content: string) =>
    db.prepare("SELECT 1 FROM background_media WHERE content_hash = ? LIMIT 1").get(content) !== undefined;

  /** Opens a packaged file after canonical containment, and checks the descriptor it got. */
  async function openContained(rootDir: string, file: string): Promise<FileHandle> {
    let root: string;
    try {
      root = await realpath(rootDir);
      if (!(await stat(root)).isDirectory()) throw new StageFailure("not_found", "The theme package is not a directory.");
    } catch (error) {
      if (error instanceof StageFailure) throw error;
      throw new StageFailure("not_found", "The theme package cannot be found.");
    }
    const candidate = resolve(root, file);
    const inside = (path: string) => path.startsWith(root + sep);
    let real: string;
    try {
      real = await realpath(candidate);
    } catch (error) {
      if (errorCode(error) === "ELOOP") throw new StageFailure("escape", `${file} is a symlink loop.`);
      throw new StageFailure("not_found", `${file} is not in the theme package.`);
    }
    if (!inside(real)) throw new StageFailure("escape", `${file} resolves outside the theme package.`);
    await deps.beforeOpen?.(real);
    let handle: FileHandle;
    try {
      handle = await open(real, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    } catch (error) {
      if (errorCode(error) === "ELOOP") throw new StageFailure("escape", `${file} changed to a symlink.`);
      throw new StageFailure("not_found", `${file} cannot be opened.`);
    }
    try {
      // The descriptor's own path, so a directory swapped between the check and
      // the open is caught. Where it cannot be read, check the path again.
      const opened = openedPath(handle.fd);
      if (opened !== null) {
        if (opened !== real) throw new StageFailure("escape", `${file} moved outside the theme package.`);
      } else {
        const again = await realpath(candidate).catch(() => null);
        const [now, held] = await Promise.all([again === null ? null : stat(again, { bigint: true }), handle.stat({ bigint: true })]);
        if (again !== real || now === null || now.dev !== held.dev || now.ino !== held.ino) {
          throw new StageFailure("escape", `${file} moved outside the theme package.`);
        }
      }
      return handle;
    } catch (error) {
      await handle.close();
      throw error;
    }
  }

  function sniffed(bytes: Buffer): Pick<Read, "mime" | "kind" | "size"> {
    const media = sniffMedia(bytes.subarray(0, SNIFF_BYTES));
    if (media === null) {
      throw new StageFailure("unsupported_type", "The clip isn't a supported type (MP4, WebM, PNG, JPEG or WebP).");
    }
    return { mime: media.mime, kind: media.kind, size: bytes.length };
  }

  const read = (key: string, bytes: Buffer): Read => ({ key, ...sniffed(bytes), content: assetIdentity(bytes) as ContentAddress, bytes });

  /** The memo row for a source key, when it can answer without reading. */
  function memo(key: string): Read | null {
    const row = db
      .prepare("SELECT content_hash, mime, media_kind, size, bytes IS NOT NULL AS has_bytes FROM background_stage WHERE source_key = ?")
      .get(key) as { content_hash: ContentAddress; mime: string; media_kind: string; size: number; has_bytes: number } | undefined;
    if (row === undefined || (row.has_bytes === 0 && !inLibrary(row.content_hash))) return null;
    return { key, content: row.content_hash, mime: row.mime, kind: row.media_kind, size: row.size, bytes: null };
  }

  /** Reads a packaged file: its source key (with the file's stamp) and, unless the memo answers, its bytes. */
  async function readFile(req: StageRequest, file: string, useMemo: boolean): Promise<Read> {
    const handle = await openContained(req.supplier.rootDir, file);
    try {
      const info = await handle.stat({ bigint: true });
      if (!info.isFile()) throw new StageFailure("not_a_file", `${file} is not a regular file.`);
      if (info.size > BigInt(MAX_MEDIA_BYTES)) throw new StageFailure("too_large", `${file} is larger than the 64 MB limit.`);
      const key = sourceKey(req, "file", file, `${info.size}:${info.mtimeNs}:${info.ino}`);
      const remembered = useMemo ? memo(key) : null;
      if (remembered !== null) return remembered;
      await deps.beforeRead?.();
      // The size checked above, plus one byte to notice a file that grew.
      const size = Number(info.size);
      const buffer = Buffer.alloc(size + 1);
      let length = 0;
      for (;;) {
        const { bytesRead } = await handle.read(buffer, length, buffer.length - length, length);
        if (bytesRead === 0) break;
        length += bytesRead;
        if (length === buffer.length) break;
      }
      // The bytes must be exactly the file that was checked: a file that grew
      // is refused as too large; one that shrank or was rewritten in place
      // (another size or modification time) as unavailable, so a Retry reads it
      // again once it is stable.
      const after = await handle.stat({ bigint: true });
      if (length > size || after.size > info.size) {
        throw new StageFailure("too_large", `${file} grew while it was being read.`);
      }
      if (length < size || after.size !== info.size || after.mtimeNs !== info.mtimeNs) {
        throw new StageFailure("unavailable", `${file} changed while it was being read. Try again once it is stable.`);
      }
      if (length === 0) throw new StageFailure("unsupported_type", `${file} is empty.`);
      return read(key, buffer.subarray(0, length));
    } finally {
      await handle.close();
    }
  }

  async function readUrl(req: StageRequest, href: string, useMemo: boolean): Promise<Read> {
    const key = sourceKey(req, "url", href);
    const remembered = useMemo ? memo(key) : null;
    if (remembered !== null) return remembered;
    try {
      const result = await downloadMedia(href, {
        ...(deps.download?.fetch === undefined ? {} : { fetch: deps.download.fetch }),
        ...(deps.download?.lookup === undefined ? {} : { lookup: deps.download.lookup }),
        ...(deps.download?.timeoutMs === undefined ? {} : { timeoutMs: deps.download.timeoutMs }),
        signal: req.signal,
      });
      return read(key, result.bytes);
    } catch (error) {
      if (req.signal.aborted) throw req.signal.reason;
      if (error instanceof BackgroundError) {
        throw new StageFailure(DOWNLOAD_CODES[error.reason] ?? "unavailable", error.message);
      }
      throw error;
    }
  }

  function sourceKey(req: StageRequest, kind: "file" | "url", location: string, stamp?: string): string {
    const parts = [req.supplier.pluginId, req.supplier.version, asset, kind, location];
    return canonicalJson(stamp === undefined ? parts : [...parts, stamp]);
  }

  /** One stage commit's body, inside `underClaim`. */
  function commitBody(req: StageRequest, item: Read, gate: boolean): Commit {
    const { key } = item;
    if (
      gate &&
      db.prepare("SELECT 1 FROM background_media WHERE content_hash IS NULL AND size = ? LIMIT 1").get(item.size) !== undefined
    ) {
      return { kind: "reread", cause: "backfill" };
    }
    const upsert = (bytes: Buffer | null, keepBytes: boolean) =>
      db
        .prepare(
          `INSERT INTO background_stage (source_key, asset, content_hash, mime, media_kind, size, bytes, generation, staged_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT (source_key) DO UPDATE SET
             content_hash = excluded.content_hash, mime = excluded.mime, media_kind = excluded.media_kind,
             size = excluded.size, bytes = CASE WHEN ? THEN background_stage.bytes ELSE excluded.bytes END,
             generation = excluded.generation, staged_at = excluded.staged_at`,
        )
        .run(key, asset, item.content, item.mime, item.kind, item.size, bytes, req.generation, now(), keepBytes ? 1 : 0);

    // Dedupe before capacity: content already in the library needs no bytes and no slot.
    if (inLibrary(item.content)) {
      upsert(null, false);
      capMemo();
      return { kind: "staged", via: "library" };
    }
    if (item.bytes === null) {
      const held = db
        .prepare("SELECT 1 FROM background_stage WHERE source_key = ? AND content_hash = ? AND bytes IS NOT NULL")
        .get(key, item.content);
      // The memo relied on a library entry that has since gone: read again.
      if (held === undefined) return { kind: "reread", cause: "premise" };
      upsert(null, true);
      return { kind: "staged", via: "stage" };
    }

    // Room for these bytes within the kind's quota, dropping older claims' bytes first.
    const budget = quota[asset].bytes;
    const others = db
      .prepare(
        `SELECT source_key, length(bytes) AS length, generation FROM background_stage
         WHERE asset = ? AND bytes IS NOT NULL AND source_key != ? ORDER BY staged_at, rowid`,
      )
      .all(asset, key) as Array<{ source_key: string; length: number; generation: number }>;
    let total = others.reduce((sum, row) => sum + row.length, 0) + item.size;
    const drop: string[] = [];
    for (const row of others) {
      if (total <= budget) break;
      if (row.generation >= req.generation) continue;
      drop.push(row.source_key);
      total -= row.length;
    }
    if (total > budget) return { kind: "stage_full" };
    const dropBytes = db.prepare("UPDATE background_stage SET bytes = NULL WHERE source_key = ?");
    for (const source of drop) dropBytes.run(source);
    upsert(item.bytes, false);
    capMemo();
    return { kind: "staged", via: "fetched" };
  }

  /** Keeps the newest memo rows (no bytes) of the kind within its cap. */
  function capMemo(): void {
    db.prepare(
      `DELETE FROM background_stage WHERE asset = ? AND bytes IS NULL AND source_key NOT IN (
         SELECT source_key FROM background_stage WHERE asset = ? AND bytes IS NULL
         ORDER BY staged_at DESC, rowid DESC LIMIT ?)`,
    ).run(asset, asset, quota[asset].memoRows);
  }

  async function stageClip(req: StageRequest): Promise<StageOutcome> {
    const source: StageSource = "file" in req.clip ? { file: req.clip.file } : { url: req.clip.url };
    if (!store.underClaim(req.generation, () => true).ok) return { ok: false, code: "superseded" };
    const readSource = (useMemo: boolean) =>
      "file" in req.clip ? readFile(req, req.clip.file, useMemo) : readUrl(req, req.clip.url, useMemo);
    try {
      let item = await readSource(req.refetch !== true);
      let gate = true;
      let backfillRechecks = 0;
      let premiseRereads = 0;
      for (;;) {
        await hasher.hashesFor(item.size);
        const committed = store.underClaim(req.generation, () => commitBody(req, item, gate));
        if (!committed.ok) return { ok: false, code: "superseded" };
        const decision = committed.value;
        if (decision.kind === "staged") {
          return { ok: true, content: item.content, source, mime: item.mime, size: item.size, via: decision.via };
        }
        if (decision.kind === "stage_full") {
          return { ok: false, code: "stage_full", source, message: "Staged theme imports are using their whole quota." };
        }
        if (decision.cause === "premise") {
          // The memo answered, so the bytes were never read: read them now.
          // Once is enough: with the bytes in hand the premise cannot fail again.
          premiseRereads += 1;
          if (premiseRereads > 1) throw new Error("The staged clip's memo went stale twice.");
          item = await readSource(false);
        } else {
          // The loop waits for the hasher again and commits the same bytes;
          // nothing is read again. If a same-size row is still unhashed after
          // that (an older build added it meanwhile), commit without the gate:
          // dedupe against hashed rows still applies, and the worst case is a
          // duplicate entry, never a wrong selection.
          backfillRechecks += 1;
          if (backfillRechecks > 1) gate = false;
        }
      }
    } catch (error) {
      if (error instanceof StageFailure) return { ok: false, code: error.code, source, message: error.message };
      throw error;
    }
  }

  return { stageClip };
}
