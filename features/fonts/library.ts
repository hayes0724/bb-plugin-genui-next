// The person's font library: adding a face by URL, or from bytes already in
// hand, and removing one. The RPC and the CLI that call these arrive with the
// fonts settings (`bb genui-next fonts add|remove`). Server only.
//
// An add checks the face and the file, then in one IMMEDIATE transaction
// dedupes before capacity (store.ts `admitFace`): the same face is answered as
// it is; a face over a file already in the library takes no file slot; a new
// file needs one of 24, and every face one of 256. A refused add writes
// nothing.
import { randomBytes } from "node:crypto";
import type Database from "better-sqlite3";
import { downloadMedia, type LookupFn } from "../background/download";
import { BackgroundError } from "../background/model";
import { assetIdentity } from "../contract/digest";
import {
  FONT_ACCEPT,
  FONT_SNIFF_BYTES,
  FONT_STYLES,
  MAX_FONT_FACES,
  MAX_FONT_FILES,
  MAX_FONT_FILE_BYTES,
  UNSUPPORTED_FONT_MESSAGE,
  canonicalWeight,
  checkFontFile,
  familyError,
  sniffFontFormat,
  type FontStyle,
} from "./format";
import { admitFace, listFaces, writeFonts, type ContentAddress, type StoredFace } from "./store";

export type FontErrorReason =
  | "invalid_face"
  | "unsupported_type"
  | "too_large"
  | "full"
  | "not_found"
  | "invalid_url"
  | "blocked_host"
  | "fetch_failed"
  | "timeout"
  // A local file (local-file.ts): outside the working directory, not a regular
  // file, changed while read, or no working directory to read from.
  | "escape"
  | "not_a_file"
  | "unavailable"
  | "no_working_directory";

export class FontError extends Error {
  constructor(
    readonly reason: FontErrorReason,
    message: string,
  ) {
    super(message);
  }
}

export interface FaceInput {
  family: string;
  /** 1–1000, or a variable range "min max"; a number or a string. */
  weight: unknown;
  style: unknown;
}

export interface LibraryDeps {
  now?: () => number;
  newId?: () => string;
  download?: { fetch?: typeof fetch; lookup?: LookupFn; timeoutMs?: number };
}

/** The face as stored, or invalid_face. */
export function checkFace(input: FaceInput): { family: string; weight: string; style: FontStyle } {
  const problem = typeof input.family === "string" ? familyError(input.family) : "The family name must be text.";
  if (problem !== null) throw new FontError("invalid_face", problem);
  const weight = canonicalWeight(input.weight);
  if (weight === null) throw new FontError("invalid_face", "The weight must be 1–1000, or a range such as 100 900.");
  if (!FONT_STYLES.includes(input.style as FontStyle)) throw new FontError("invalid_face", "The style must be normal or italic.");
  return { family: input.family, weight, style: input.style as FontStyle };
}

/** Adds a face from bytes in hand (a download, or a test). */
export function addFontBytes(
  db: Database.Database,
  input: FaceInput & { bytes: Buffer; source: "file" | "url"; sourceUrl: string | null; origin?: string | null },
  deps: LibraryDeps = {},
): { outcome: "added" | "exists"; face: StoredFace } {
  const face = checkFace(input);
  const check = checkFontFile(input.bytes);
  if (!check.ok) throw new FontError(check.code, check.message);
  const content = assetIdentity(input.bytes) as ContentAddress;
  const now = (deps.now ?? Date.now)();
  const id = (deps.newId ?? (() => randomBytes(12).toString("hex")))();
  const result = writeFonts(db, (f) => {
    const admission = admitFace(db, { ...face, content });
    if (admission.admit === "exists") return { outcome: "exists" as const, id: admission.id };
    if (admission.admit === "full") {
      throw new FontError(
        "full",
        admission.what === "files"
          ? `The font library already holds ${MAX_FONT_FILES} files. Remove one to add another.`
          : `The font library already holds ${MAX_FONT_FACES} faces. Remove one to add another.`,
      );
    }
    if (admission.admit === "room") f.putFile(content, input.bytes, now);
    return f.addFace({ id, ...face, content, source: input.source, sourceUrl: input.sourceUrl, origin: input.origin ?? null, createdAt: now });
  });
  const stored = listFaces(db).find((entry) => entry.id === result.id);
  if (stored === undefined) throw new Error("The font face was not stored.");
  return { outcome: result.outcome, face: stored };
}

const DOWNLOAD_REASONS: Partial<Record<string, FontErrorReason>> = {
  invalid_url: "invalid_url",
  blocked_host: "blocked_host",
  too_large: "too_large",
  unsupported_type: "unsupported_type",
  timeout: "timeout",
  fetch_failed: "fetch_failed",
};

/**
 * Downloads a font with the backdrop's guards (every hop's host, redirects,
 * size, timeout), after checking the face. Writes nothing: the caller adds
 * the bytes in its own transaction (addFontBytes), so a download never runs
 * inside one.
 */
export async function downloadFont(
  input: FaceInput & { url: string },
  deps: LibraryDeps & { signal?: AbortSignal } = {},
): Promise<{ bytes: Buffer; finalUrl: string }> {
  checkFace(input);
  try {
    const result = await downloadMedia(input.url, {
      sniff: sniffFontFormat,
      sniffBytes: FONT_SNIFF_BYTES,
      accept: FONT_ACCEPT,
      unsupportedMessage: UNSUPPORTED_FONT_MESSAGE,
      maxBytes: MAX_FONT_FILE_BYTES,
      ...(deps.download?.fetch === undefined ? {} : { fetch: deps.download.fetch }),
      ...(deps.download?.lookup === undefined ? {} : { lookup: deps.download.lookup }),
      ...(deps.download?.timeoutMs === undefined ? {} : { timeoutMs: deps.download.timeoutMs }),
      ...(deps.signal === undefined ? {} : { signal: deps.signal }),
    });
    return { bytes: result.bytes, finalUrl: result.finalUrl.href };
  } catch (error) {
    if (error instanceof BackgroundError) throw new FontError(DOWNLOAD_REASONS[error.reason] ?? "fetch_failed", error.message);
    throw error;
  }
}

/** Downloads a font, then adds it in its own transaction. */
export async function addFontFromUrl(
  db: Database.Database,
  input: FaceInput & { url: string },
  deps: LibraryDeps & { signal?: AbortSignal } = {},
): Promise<{ outcome: "added" | "exists"; face: StoredFace }> {
  const { bytes, finalUrl } = await downloadFont(input, deps);
  return addFontBytes(db, { ...input, bytes, source: "url", sourceUrl: finalUrl }, deps);
}

/** Removes a face; its file goes when nothing else holds it. */
export function removeFont(db: Database.Database, id: string): void {
  if (!writeFonts(db, (f) => f.removeFace(id))) throw new FontError("not_found", "There is no font face with that id.");
}
