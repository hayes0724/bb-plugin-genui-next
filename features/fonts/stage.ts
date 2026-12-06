// Staging a theme's font file: its bytes go into the font store, held by a
// fonts_stage row under the run's claim, and nothing else. Staging never adds
// a face or touches an appearance table; a staged file becomes a face only in
// a publish that passed its generation check (promote.ts). Server only.
//
// It follows the clip's stager (features/background/stage.ts, design 29.3
// §2) with the font limits, and without the background hasher's gate: font
// rows are hashed when they are written, so there is nothing to wait for.
//
// A packaged file is opened through the shared reader (containment, the
// opened descriptor, a regular file within 8 MiB), and the memo is asked
// before a byte is read. A URL goes through the backdrop's downloader with
// the font sniffer. Either way the whole file is checked (format.ts); the
// name and the remote type never decide.
import type Database from "better-sqlite3";
import type { AppearanceStore } from "../appearance/store";
import { downloadMedia, type LookupFn } from "../background/download";
import { BackgroundError, type BackgroundErrorReason } from "../background/model";
import type { FailureCode, StageSource } from "../background/content";
import { assetIdentity, canonicalJson } from "../contract/digest";
import { openPackageFile, PackageFileError } from "../shared/package-file";
import {
  FONT_ACCEPT,
  FONT_SNIFF_BYTES,
  MAX_FONT_FILE_BYTES,
  UNSUPPORTED_FONT_MESSAGE,
  checkFontFile,
  sniffFontFormat,
  type FontFormat,
} from "./format";
import { inLibrary, withFonts, type ContentAddress, type FontStageRow } from "./store";

const MiB = 1024 * 1024;

/** Staged font bytes and memo rows allowed. */
export const FONT_STAGE_QUOTA = { bytes: 64 * MiB, memoRows: 256 } as const;
export type FontStageQuota = { bytes: number; memoRows: number };

/** Where a font file comes from: a file's `file` or `url`. */
export type FontSource = StageSource;

export type FontStageOutcome =
  | { ok: true; content: ContentAddress; source: FontSource; format: FontFormat; size: number; via: "library" | "stage" | "fetched" }
  | { ok: false; code: "superseded" }
  | { ok: false; code: FailureCode; source: FontSource; message: string };

export interface FontStageRequest {
  /** From `store.claim`. */
  generation: number;
  supplier: { pluginId: string; version: string; rootDir: string };
  /** One file of a font family declaration, already valid against the fonts asset schema. */
  source: FontSource;
  /** Retry and Reset to theme: ignore the memo and read the source again. */
  refetch?: boolean;
  /** The run's signal; an abort is thrown, not reported as a failure. */
  signal: AbortSignal;
}

export interface FontStagerDeps {
  db: Database.Database;
  store: Pick<AppearanceStore, "underClaim">;
  download?: { fetch?: typeof fetch; lookup?: LookupFn; timeoutMs?: number };
  now?: () => number;
  quota?: FontStageQuota;
  /** Test seam: runs between the path check and the open. */
  beforeOpen?: (real: string) => void | Promise<void>;
  /** Test seam: runs after the memo was asked and before the bytes are read. */
  beforeRead?: () => void | Promise<void>;
  /** The path of an open descriptor, or null where it cannot be read. Default: /proc/self/fd. */
  openedPath?: (fd: number) => string | null;
}

type Commit = { kind: "staged"; via: "library" | "stage" | "fetched" } | { kind: "reread" } | { kind: "stage_full" };

interface Read {
  key: string;
  content: ContentAddress;
  format: FontFormat;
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

export function createFontStager(deps: FontStagerDeps) {
  const { db, store } = deps;
  const now = deps.now ?? Date.now;
  const quota = deps.quota ?? FONT_STAGE_QUOTA;

  const sourceKey = (req: FontStageRequest, kind: "file" | "url", location: string, stamp?: string) => {
    const parts = [req.supplier.pluginId, req.supplier.version, "font", kind, location];
    return canonicalJson(stamp === undefined ? parts : [...parts, stamp]);
  };

  function checked(key: string, bytes: Buffer): Read {
    const check = checkFontFile(bytes);
    if (!check.ok) throw new StageFailure(check.code, check.message);
    return { key, content: assetIdentity(bytes) as ContentAddress, format: check.format, size: bytes.length, bytes };
  }

  /** The memo row for a source key, when it can answer without reading: held, or naming a file in the library. */
  function memo(key: string): Read | null {
    const row = db.prepare("SELECT content_hash, format, size, held FROM fonts_stage WHERE source_key = ?").get(key) as
      | { content_hash: ContentAddress; format: FontFormat; size: number; held: number }
      | undefined;
    if (row === undefined || (row.held === 0 && !inLibrary(db, row.content_hash))) return null;
    return { key, content: row.content_hash, format: row.format, size: row.size, bytes: null };
  }

  async function readFile(req: FontStageRequest, file: string, useMemo: boolean): Promise<Read> {
    const asFailure = (error: unknown) => (error instanceof PackageFileError ? new StageFailure(error.code, error.message) : error);
    let opened;
    try {
      opened = await openPackageFile(req.supplier.rootDir, file, {
        maxBytes: MAX_FONT_FILE_BYTES,
        ...(deps.beforeOpen === undefined ? {} : { beforeOpen: deps.beforeOpen }),
        ...(deps.openedPath === undefined ? {} : { openedPath: deps.openedPath }),
      });
    } catch (error) {
      throw asFailure(error);
    }
    try {
      const key = sourceKey(req, "file", file, opened.stamp);
      const remembered = useMemo ? memo(key) : null;
      if (remembered !== null) return remembered;
      await deps.beforeRead?.();
      let bytes: Buffer;
      try {
        bytes = await opened.read();
      } catch (error) {
        throw asFailure(error);
      }
      return checked(key, bytes);
    } finally {
      await opened.close();
    }
  }

  async function readUrl(req: FontStageRequest, href: string, useMemo: boolean): Promise<Read> {
    const key = sourceKey(req, "url", href);
    const remembered = useMemo ? memo(key) : null;
    if (remembered !== null) return remembered;
    try {
      const result = await downloadMedia(href, {
        sniff: sniffFontFormat,
        sniffBytes: FONT_SNIFF_BYTES,
        accept: FONT_ACCEPT,
        unsupportedMessage: UNSUPPORTED_FONT_MESSAGE,
        maxBytes: MAX_FONT_FILE_BYTES,
        ...(deps.download?.fetch === undefined ? {} : { fetch: deps.download.fetch }),
        ...(deps.download?.lookup === undefined ? {} : { lookup: deps.download.lookup }),
        ...(deps.download?.timeoutMs === undefined ? {} : { timeoutMs: deps.download.timeoutMs }),
        signal: req.signal,
      });
      return checked(key, result.bytes);
    } catch (error) {
      if (req.signal.aborted) throw req.signal.reason;
      if (error instanceof BackgroundError) throw new StageFailure(DOWNLOAD_CODES[error.reason] ?? "unavailable", error.message);
      throw error;
    }
  }

  /** One stage commit's body, inside `underClaim`, through the transaction's one FontsTx. */
  function commitBody(req: FontStageRequest, item: Read): Commit {
    const row: FontStageRow = {
      key: item.key,
      content: item.content,
      format: item.format,
      size: item.size,
      generation: req.generation,
      stagedAt: now(),
    };
    return withFonts(db, (f): Commit => {
      // Dedupe before capacity: a file already in the library needs no bytes and no quota.
      if (inLibrary(db, item.content)) {
        f.upsertStage(row, "none");
        f.capMemo(quota.memoRows);
        return { kind: "staged", via: "library" };
      }
      if (item.bytes === null) {
        const held = db.prepare("SELECT 1 FROM fonts_stage WHERE source_key = ? AND content_hash = ? AND held = 1").get(item.key, item.content);
        // The memo relied on a library face that has since gone: read again.
        if (held === undefined) return { kind: "reread" };
        f.upsertStage(row, "keep");
        return { kind: "staged", via: "stage" };
      }
      // Room within the quota, dropping older claims' holds first.
      const others = db
        .prepare("SELECT source_key, size, generation FROM fonts_stage WHERE held = 1 AND source_key != ? ORDER BY staged_at, rowid")
        .all(item.key) as Array<{ source_key: string; size: number; generation: number }>;
      let total = others.reduce((sum, other) => sum + other.size, 0) + item.size;
      const drop: string[] = [];
      for (const other of others) {
        if (total <= quota.bytes) break;
        if (other.generation >= req.generation) continue;
        drop.push(other.source_key);
        total -= other.size;
      }
      if (total > quota.bytes) return { kind: "stage_full" };
      for (const key of drop) f.unholdStage(key);
      f.upsertStage(row, { bytes: item.bytes });
      f.capMemo(quota.memoRows);
      return { kind: "staged", via: "fetched" };
    });
  }

  async function stageFont(req: FontStageRequest): Promise<FontStageOutcome> {
    const source: FontSource = "file" in req.source ? { file: req.source.file } : { url: req.source.url };
    if (!store.underClaim(req.generation, () => true).ok) return { ok: false, code: "superseded" };
    const readSource = (useMemo: boolean) =>
      "file" in source ? readFile(req, source.file, useMemo) : readUrl(req, source.url, useMemo);
    try {
      let item = await readSource(req.refetch !== true);
      for (let rereads = 0; ; rereads += 1) {
        const committed = store.underClaim(req.generation, () => commitBody(req, item));
        if (!committed.ok) return { ok: false, code: "superseded" };
        const decision = committed.value;
        if (decision.kind === "staged") {
          return { ok: true, content: item.content, source, format: item.format, size: item.size, via: decision.via };
        }
        if (decision.kind === "stage_full") {
          return { ok: false, code: "stage_full", source, message: "Staged theme fonts are using their whole quota." };
        }
        // The memo answered, so the bytes were never read: read them now.
        // Once is enough: with the bytes in hand the premise cannot fail again.
        if (rereads > 0) throw new Error("The staged font's memo went stale twice.");
        item = await readSource(false);
      }
    } catch (error) {
      if (error instanceof StageFailure) return { ok: false, code: error.code, source, message: error.message };
      throw error;
    }
  }

  return { stageFont };
}
