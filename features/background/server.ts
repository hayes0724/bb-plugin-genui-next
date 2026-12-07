// Background feature, server side: storage, RPC, the /media route, and the
// `bb genui-next background` CLI. Media bytes live in the plugin's own SQLite
// database, in content-addressed 2 MiB pieces (content-store.ts); kv is capped
// at 256 KB per value, so it cannot hold them.
import { createHash, randomBytes } from "node:crypto";
import {
  PluginCliError,
  cliCommand,
  defineRpcContract,
  experimental_PluginRpcRefusal,
  type BbPluginApi,
  type PluginCliCommand,
  type PluginCliResult,
} from "@get-bb/plugin-sdk";
import { z } from "zod";
import type { ServerFeatureRegistration } from "../server";
import { APPEARANCE_CHANGED_CHANNEL } from "../appearance/model";
import { signalFeature } from "../appearance/signal";
import { openAppearanceStore } from "../appearance/server";
import type { AppearanceView, Tx, WriteOutcome } from "../appearance/store";
import {
  downloadMedia,
  parseDownloadUrl,
  type LookupFn,
} from "./download";
import { assetIdentity } from "../contract/digest";
import { commitRow, startMediaHasher, type MediaHasher, type MediaHasherOptions } from "./hasher";
import type { ContentAddress } from "./content";
import { uploadChunksMatch, withContent } from "./content-store";
import { SNIFF_BYTES, serveMedia, sniffMedia } from "./media";
import {
  BACKGROUND_CHANGED_CHANNEL,
  BackgroundError,
  backgroundSettings,
  DEFAULT_SETTINGS,
  MAX_CHUNK_BYTES,
  MAX_LIBRARY_ENTRIES,
  MAX_MEDIA_BYTES,
  MAX_NAME_LENGTH,
  SETTING_KEYS,
  UPLOAD_EXPIRY_MS,
  formatBytes,
  isMediaMime,
  mediaUrl,
  refusalCodeFor,
  settingsPatchSchema,
  snapshotSchema,
  updateSettingsInputSchema,
  updateSettingsReplySchema,
  type MediaInfo,
  type MediaKind,
  type Settings,
  type SettingsPatch,
  type Snapshot,
  type UpdateSettingsReply,
} from "./model";

const emptyInput = z.null();
const idInput = z.strictObject({ id: z.string() });

export const rpcContract = defineRpcContract({
  "background.get": { input: emptyInput, output: snapshotSchema },
  "background.updateSettings": { input: updateSettingsInputSchema, output: updateSettingsReplySchema },
  "background.setActive": {
    input: z.strictObject({ id: z.string().nullable() }),
    output: snapshotSchema,
  },
  "background.rename": {
    input: z.strictObject({
      id: z.string(),
      name: z.string().trim().min(1).max(MAX_NAME_LENGTH),
    }),
    output: snapshotSchema,
  },
  "background.remove": { input: idInput, output: snapshotSchema },
  "background.addFromUrl": {
    input: z.strictObject({
      url: z.string().min(1).max(2048),
      name: z.string().optional(),
    }),
    output: snapshotSchema,
  },
  "background.reset": { input: emptyInput, output: snapshotSchema },
  // The type and size are checked in the handlers, not here, so a refusal
  // carries the readable message and the reason code from the RPC table.
  "background.beginUpload": {
    input: z.strictObject({
      name: z.string().max(1000),
      mime: z.string().max(200),
      size: z.number().int().min(1),
    }),
    output: z.strictObject({ uploadId: z.string() }),
  },
  "background.appendChunk": {
    input: z.strictObject({
      uploadId: z.string(),
      index: z.number().int().min(0),
      base64: z.string().min(1).max(Math.ceil(MAX_CHUNK_BYTES / 3) * 4),
    }),
    output: z.strictObject({ received: z.number().int().min(0) }),
  },
  "background.finishUpload": {
    input: z.strictObject({ uploadId: z.string() }),
    output: snapshotSchema,
  },
});

/** Seams for tests: the network and DNS are the only outside world. */
export interface BackgroundDeps {
  fetch?: typeof fetch;
  lookup?: LookupFn;
  downloadTimeoutMs?: number;
  /** The clock, for upload expiry. */
  now?: () => number;
  /** The background hasher's pacing, for tests that catch it mid-row. */
  hasher?: Pick<MediaHasherOptions, "pause" | "sliceBytes">;
}

interface MediaRow {
  id: string;
  name: string;
  kind: MediaKind;
  mime: string;
  size: number;
  source: "url" | "upload";
  source_url: string | null;
  created_at: number;
}

/** The decoded last path segment without its extension, or null when empty. */
export function nameFromUrl(url: URL): string | null {
  const segment = url.pathname.split("/").filter(Boolean).pop() ?? "";
  let decoded = segment;
  try {
    decoded = decodeURIComponent(segment);
  } catch {
    // A malformed escape: keep the raw segment.
  }
  const dot = decoded.lastIndexOf(".");
  const stem = dot > 0 ? decoded.slice(0, dot) : decoded;
  const name = stem.trim().slice(0, MAX_NAME_LENGTH);
  return name === "" ? null : name;
}

function toRefusal(error: BackgroundError): experimental_PluginRpcRefusal {
  return new experimental_PluginRpcRefusal({
    code: refusalCodeFor(error.reason),
    message: error.message,
    issues: [{ message: error.reason, path: ["reason"] }],
  });
}

/** Runs an RPC handler body, turning expected refusals into RPC refusals. */
async function asRefusals<T>(body: () => T | Promise<T>): Promise<T> {
  try {
    return await body();
  } catch (error) {
    if (error instanceof BackgroundError) throw toRefusal(error);
    throw error;
  }
}

/** Runs a CLI body, turning expected refusals into CLI errors. */
async function asCliErrors(
  body: () => PluginCliResult | Promise<PluginCliResult>,
): Promise<PluginCliResult> {
  try {
    return await body();
  } catch (error) {
    if (error instanceof BackgroundError) {
      throw new PluginCliError(error.message, { code: error.reason });
    }
    throw error;
  }
}

/** The selection's path in the appearance store. */
const MEDIA_PATH = "background.media";

/** A write the store refused as invalid, as the refusal people see. */
function refusedWrite(outcome: Exclude<WriteOutcome, { ok: true }>): BackgroundError {
  if (outcome.code === "invalid") {
    const issue = outcome.issues[0];
    return new BackgroundError("invalid", issue === undefined ? "Not accepted." : `${issue.path}: ${issue.message}`);
  }
  return new BackgroundError("conflict", "The appearance changed elsewhere; showing the current value.");
}

const BASE64 = /^[A-Za-z0-9+/]*={0,2}$/;

/** Decodes a chunk strictly: Buffer.from would silently skip bad characters. */
function decodeChunk(base64: string): Buffer {
  if (base64.length % 4 !== 0 || !BASE64.test(base64)) {
    throw new BackgroundError("invalid", "The chunk is not valid base64.");
  }
  const chunk = Buffer.from(base64, "base64");
  if (chunk.byteLength === 0 || chunk.byteLength > MAX_CHUNK_BYTES) {
    throw new BackgroundError(
      "invalid",
      `A chunk must hold between 1 byte and ${formatBytes(MAX_CHUNK_BYTES)}.`,
    );
  }
  return chunk;
}

const jsonOption = {
  json: {
    type: "boolean" as const,
    description: "Emit machine-readable JSON",
  },
};

function describeEntry(entry: MediaInfo): string {
  return `${entry.name} (${entry.id}, ${entry.kind}, ${formatBytes(entry.size)})`;
}

/** A CLI argument as the value to validate; the leaf descriptor decides how. */
function parseSettingValue(key: keyof Settings, raw: string): unknown {
  const parsed = backgroundSettings.parseText(key, raw);
  if (!parsed.ok) throw new BackgroundError("invalid", parsed.message);
  return parsed.value;
}

export function registerBackgroundServer(
  bb: BbPluginApi,
  deps: BackgroundDeps = {},
): ServerFeatureRegistration & { hasher: MediaHasher } {
  // Tables come from features/migrations.ts, which server.ts runs first.
  const db = bb.storage.database();

  const lifecycle = new AbortController();
  bb.onDispose(() => lifecycle.abort());
  const now = deps.now ?? Date.now;

  // ---- State -------------------------------------------------------------
  // The settings and the selection live in the appearance store, one revision
  // behind one pointer. The library is this feature's own table, read inside
  // the store's transaction, so a snapshot never mixes two commits.
  const store = openAppearanceStore(bb, db);

  function listLibrary(): MediaInfo[] {
    const rows = db
      .prepare(
        `SELECT id, name, kind, mime, size, source, source_url, created_at
         FROM background_media ORDER BY created_at DESC, rowid DESC`,
      )
      .all() as MediaRow[];
    return rows.flatMap((row) =>
      isMediaMime(row.mime)
        ? [
            {
              id: row.id,
              name: row.name,
              kind: row.kind,
              mime: row.mime,
              size: row.size,
              source: row.source,
              sourceUrl: row.source_url,
              createdAt: row.created_at,
              url: mediaUrl(bb.pluginId, row.id),
            },
          ]
        : [],
    );
  }

  function snapshotOf(view: AppearanceView): Snapshot {
    const settings = Object.fromEntries(
      SETTING_KEYS.map((key) => [key, view.values[`background.${key}`]]),
    ) as Settings;
    return {
      settings,
      // Resolved: null for no selection, and for a selection since removed.
      activeId: (view.values[MEDIA_PATH] as string | null | undefined) ?? null,
      library: listLibrary(),
      revision: view.revision,
      seq: view.seq,
      epoch: view.epoch,
    };
  }

  function snapshot(): Snapshot {
    return store.read(snapshotOf);
  }

  /**
   * Every mutation runs here: one transaction, and, only if it committed a
   * change, the signal on both channels after the commit. The payload says
   * where the change sits in commit order, so a client can skip a re-read.
   */
  function change<T>(body: (tx: Tx) => T): { value: T; snapshot: Snapshot } {
    const result = store.transact(body, snapshotOf);
    if (result.changed) {
      const signal = { seq: result.view.seq, epoch: result.view.epoch };
      signalFeature(bb, [BACKGROUND_CHANGED_CHANNEL, APPEARANCE_CHANGED_CHANNEL], signal);
    }
    return { value: result.value, snapshot: result.view };
  }

  /** A blind write: it cannot conflict, and a refused value is the caller's error. */
  function writeBlind(tx: Tx, set: Record<string, unknown>, cause: "edit" | "reset" | "media"): void {
    const outcome = tx.write({ expected: null, set, cause });
    if (!outcome.ok) throw refusedWrite(outcome);
  }

  function mediaExists(id: string): boolean {
    return db.prepare("SELECT 1 AS found FROM background_media WHERE id = ?").get(id) !== undefined;
  }

  function libraryCount(): number {
    const row = db
      .prepare("SELECT count(*) AS count FROM background_media")
      .get() as { count: number };
    return row.count;
  }

  function assertRoom(): void {
    if (libraryCount() >= MAX_LIBRARY_ENTRIES) {
      throw new BackgroundError(
        "library_full",
        `The library already holds ${MAX_LIBRARY_ENTRIES} entries. Remove one first.`,
      );
    }
  }

  // ---- Uploads -------------------------------------------------------------

  /** Deletes uploads nobody finished within the expiry window. */
  function sweepUploads(): void {
    db.prepare("DELETE FROM background_upload WHERE started_at < ?").run(
      now() - UPLOAD_EXPIRY_MS,
    );
  }

  /** An in-flight upload by id; one past its window counts as gone. */
  function findUpload(uploadId: string): {
    name: string;
    expected: number;
    received: number;
  } {
    sweepUploads();
    const row = db
      .prepare(
        "SELECT name, expected, received FROM background_upload WHERE id = ?",
      )
      .get(uploadId) as
      | { name: string; expected: number; received: number }
      | undefined;
    if (row === undefined) {
      throw new BackgroundError(
        "not_found",
        "That upload has expired or does not exist. Start it again.",
      );
    }
    return row;
  }

  // ---- Operations (shared by RPC and CLI) ---------------------------------

  const service = {
    get: snapshot,

    /**
     * A settings change. With `expected` it is checked (the editor sends the
     * revision its control was showing) and a conflict is a reply, carrying
     * the current snapshot; without it the write is blind, as the CLI's.
     */
    updateSettings(patch: SettingsPatch, expected?: { epoch: string; revision: number }): UpdateSettingsReply {
      const set = Object.fromEntries(
        Object.entries(patch)
          .filter(([, value]) => value !== undefined)
          .map(([key, value]) => [`background.${key}`, value]),
      );
      const { value: outcome, snapshot: after } = change((tx) =>
        tx.write({ expected: expected ?? null, set, cause: "edit" }),
      );
      if (outcome.ok) return after;
      if (outcome.code === "invalid") throw refusedWrite(outcome);
      return {
        ...after,
        conflict: { reason: outcome.reason, conflicts: outcome.conflicts },
      };
    },

    /** Selects an entry, or none. Blind: the last selection wins. */
    setActive(id: string | null): Snapshot {
      return change((tx) => {
        if (id !== null && !mediaExists(id)) {
          throw new BackgroundError("not_found", "No background has that id.");
        }
        writeBlind(tx, { [MEDIA_PATH]: id }, "media");
      }).snapshot;
    },

    rename(id: string, name: string): Snapshot {
      return change((tx) => {
        const result = db
          .prepare("UPDATE background_media SET name = ? WHERE id = ?")
          .run(name, id);
        if (result.changes === 0) {
          throw new BackgroundError("not_found", "No background has that id.");
        }
        tx.bumpSeq();
      }).snapshot;
    },

    /**
     * Deletes an entry. Layers that name it keep the reference and resolve to
     * no background, so nothing a theme or the person chose is rewritten.
     */
    remove(id: string): Snapshot {
      return change((tx) => {
        if (!withContent(db, (c) => c.removeLibrary(id))) {
          throw new BackgroundError("not_found", "No background has that id.");
        }
        tx.bumpSeq();
      }).snapshot;
    },

    /** Writes every setting's factory value; under a theme they become edits. The selection is kept. */
    reset(): Snapshot {
      return change((tx) =>
        writeBlind(
          tx,
          Object.fromEntries(SETTING_KEYS.map((key) => [`background.${key}`, DEFAULT_SETTINGS[key]])),
          "reset",
        ),
      ).snapshot;
    },

    async addFromUrl(
      input: { url: string; name?: string | undefined },
      signal?: AbortSignal,
    ): Promise<Snapshot> {
      const pasted = parseDownloadUrl(input.url);
      assertRoom();
      const result = await downloadMedia(input.url, {
        ...(deps.fetch === undefined ? {} : { fetch: deps.fetch }),
        ...(deps.lookup === undefined ? {} : { lookup: deps.lookup }),
        ...(deps.downloadTimeoutMs === undefined
          ? {}
          : { timeoutMs: deps.downloadTimeoutMs }),
        signal:
          signal === undefined
            ? lifecycle.signal
            : AbortSignal.any([lifecycle.signal, signal]),
      });
      const id = randomBytes(12).toString("hex");
      const contentHash = assetIdentity(result.bytes) as ContentAddress;
      const explicitName = input.name?.trim().slice(0, MAX_NAME_LENGTH) ?? "";
      return change((tx) => {
        // Another add may have finished while this download ran.
        assertRoom();
        const name =
          explicitName !== ""
            ? explicitName
            : (nameFromUrl(result.finalUrl) ?? `Background ${libraryCount() + 1}`);
        withContent(db, (c) =>
          c.insertLibrary(
            {
              id,
              name,
              content: contentHash,
              kind: result.media.kind,
              mime: result.media.mime,
              size: result.bytes.byteLength,
              source: "url",
              sourceUrl: pasted.href,
              createdAt: now(),
              origin: null,
            },
            { bytes: result.bytes },
          ),
        );
        writeBlind(tx, { [MEDIA_PATH]: id }, "media");
      }).snapshot;
    },

    // ---- Chunked upload -----------------------------------------------------
    // Local-auth routes need JSON bodies, so a file travels as base64 chunks.
    // Chunk `i` covers bytes [i * 2 MiB, ...): every chunk but the last holds
    // exactly 2 MiB, which is how order is checked without extra state.

    beginUpload(input: { name: string; mime: string; size: number }): {
      uploadId: string;
    } {
      if (input.size > MAX_MEDIA_BYTES) {
        throw new BackgroundError(
          "too_large",
          `That file is ${formatBytes(input.size)}; the limit is ${formatBytes(MAX_MEDIA_BYTES)}.`,
        );
      }
      assertRoom();
      sweepUploads();
      const uploadId = randomBytes(12).toString("hex");
      db.prepare(
        `INSERT INTO background_upload (id, name, mime, expected, received, bytes, started_at)
         VALUES (?, ?, ?, ?, 0, x'', ?)`,
      ).run(
        uploadId,
        input.name.trim().slice(0, MAX_NAME_LENGTH),
        input.mime,
        input.size,
        now(),
      );
      return { uploadId };
    },

    appendChunk(input: { uploadId: string; index: number; base64: string }): {
      received: number;
    } {
      const upload = findUpload(input.uploadId);
      const chunk = decodeChunk(input.base64);
      if (input.index * MAX_CHUNK_BYTES !== upload.received) {
        throw new BackgroundError(
          "conflict",
          `Chunk ${input.index} does not follow the ${upload.received} bytes received. Send chunks in order, 2 MiB each except the last.`,
        );
      }
      if (upload.received + chunk.byteLength > upload.expected) {
        throw new BackgroundError(
          "invalid",
          `The chunks add up to more than the ${upload.expected} bytes declared.`,
        );
      }
      if (chunk.byteLength !== MAX_CHUNK_BYTES && upload.received + chunk.byteLength !== upload.expected) {
        throw new BackgroundError("invalid", "Every chunk except the last must hold exactly 2 MiB.");
      }
      db.transaction(() => {
        db.prepare("INSERT INTO background_upload_chunk (upload_id, chunk_index, bytes) VALUES (?, ?, ?)")
          .run(input.uploadId, input.index, chunk);
        db.prepare("UPDATE background_upload SET received = received + ? WHERE id = ?")
          .run(chunk.byteLength, input.uploadId);
      })();
      return { received: upload.received + chunk.byteLength };
    },

    finishUpload(uploadId: string): Snapshot {
      const upload = findUpload(uploadId);
      if (upload.received !== upload.expected) {
        throw new BackgroundError(
          "invalid",
          `Received ${upload.received} of ${upload.expected} bytes. Send the rest, or start the upload again.`,
        );
      }
      // One pass over the stored pieces, one at a time: the content hash, the
      // sniff of the first bytes, and each piece's length against the size.
      // Nothing is joined; the pieces move into the content store as they are.
      // Synchronous from here to the commit, so no chunk can arrive between.
      const hash = createHash("sha256");
      const lengths: { index: number; length: number }[] = [];
      let head = Buffer.alloc(0);
      for (const chunk of db
        .prepare("SELECT chunk_index, bytes FROM background_upload_chunk WHERE upload_id = ? ORDER BY chunk_index")
        .iterate(uploadId) as IterableIterator<{ chunk_index: number; bytes: Buffer }>) {
        hash.update(chunk.bytes);
        lengths.push({ index: chunk.chunk_index, length: chunk.bytes.length });
        if (head.length < SNIFF_BYTES) head = Buffer.concat([head, chunk.bytes.subarray(0, SNIFF_BYTES - head.length)]);
      }
      const contentHash = `sha256:${hash.digest("hex")}` as ContentAddress;
      if (!uploadChunksMatch(lengths, upload.expected)) {
        // A stored piece that appendChunk would not have accepted: nothing to finish.
        db.prepare("DELETE FROM background_upload WHERE id = ?").run(uploadId);
        throw new BackgroundError("invalid", "The upload's pieces don't add up to its size. Start the upload again.");
      }
      const media = sniffMedia(head);
      if (media === null) {
        // Nothing here can become a background; free the space.
        db.prepare("DELETE FROM background_upload WHERE id = ?").run(uploadId);
        throw new BackgroundError(
          "unsupported_type",
          "That file isn't a supported type. GenUI Next accepts MP4, WebM, PNG, JPEG, and WebP.",
        );
      }
      const id = randomBytes(12).toString("hex");
      return change((tx) => {
        assertRoom();
        const name =
          upload.name !== "" ? upload.name : `Background ${libraryCount() + 1}`;
        withContent(db, (c) =>
          c.insertLibrary(
            {
              id,
              name,
              content: contentHash,
              kind: media.kind,
              mime: media.mime,
              size: upload.expected,
              source: "upload",
              sourceUrl: null,
              createdAt: now(),
              origin: null,
            },
            { uploadId },
          ),
        );
        db.prepare("DELETE FROM background_upload WHERE id = ?").run(uploadId);
        writeBlind(tx, { [MEDIA_PATH]: id }, "media");
      }).snapshot;
    },
  };

  // ---- RPC ----------------------------------------------------------------

  bb.rpc.register(rpcContract, {
    "background.get": () => service.get(),
    "background.updateSettings": ({ expected, ...patch }) => asRefusals(() => service.updateSettings(patch, expected)),
    "background.setActive": ({ id }) => asRefusals(() => service.setActive(id)),
    "background.rename": ({ id, name }) => asRefusals(() => service.rename(id, name)),
    "background.remove": ({ id }) => asRefusals(() => service.remove(id)),
    "background.addFromUrl": (input) => asRefusals(() => service.addFromUrl(input)),
    "background.reset": () => asRefusals(() => service.reset()),
    "background.beginUpload": (input) => asRefusals(() => service.beginUpload(input)),
    "background.appendChunk": (input) => asRefusals(() => service.appendChunk(input)),
    "background.finishUpload": ({ uploadId }) => asRefusals(() => service.finishUpload(uploadId)),
  });

  // A schedule, so an abandoned upload's bytes go within minutes of expiring
  // rather than waiting for the next upload to start.
  bb.background.schedule("expire-uploads", "*/5 * * * *", () => {
    sweepUploads();
  });

  // ---- HTTP ---------------------------------------------------------------

  const mediaRoute = (context: {
    req: {
      query(name: string): string | undefined;
      header(name: string): string | undefined;
      method: string;
    };
  }) =>
    serveMedia(db, {
      id: context.req.query("id"),
      method: context.req.method,
      range: context.req.header("range"),
    });
  bb.http.route("GET", "/background/media", mediaRoute);
  bb.http.route("HEAD", "/background/media", mediaRoute);

  // ---- Content hashes ------------------------------------------------------
  // Rows from an earlier build, or an older build after a downgrade, keep
  // their bytes in their own column and may have no hash yet; the hasher
  // hashes and converts them after registration, through `change`.
  const hasher: MediaHasher = startMediaHasher({
    db,
    signal: lifecycle.signal,
    commit: (input) => {
      change((tx) => commitRow(db, tx, { ...input, path: MEDIA_PATH }));
    },
    ...deps.hasher,
  });

  // ---- CLI ----------------------------------------------------------------

  function resolveEntry(ref: string): MediaInfo {
    const library = listLibrary();
    const byId = library.find((entry) => entry.id === ref);
    if (byId !== undefined) return byId;
    const wanted = ref.trim().toLowerCase();
    const matches = library.filter((entry) => entry.name.toLowerCase() === wanted);
    if (matches.length === 1 && matches[0] !== undefined) return matches[0];
    if (matches.length > 1) {
      throw new PluginCliError(
        `"${ref}" matches ${matches.length} backgrounds: ${matches.map((entry) => entry.id).join(", ")}.`,
        { code: "ambiguous", hint: "Use an id from `bb genui-next background list`." },
      );
    }
    throw new PluginCliError(`No background matches "${ref}".`, {
      code: "not_found",
      hint: "Run `bb genui-next background list` to see ids and names.",
    });
  }

  const reply = (json: boolean, value: unknown, text: string): PluginCliResult => ({
    exitCode: 0,
    stdout: json ? JSON.stringify(value) : text,
  });

  const activeEntry = (state: Snapshot): MediaInfo | null =>
    state.library.find((entry) => entry.id === state.activeId) ?? null;

  const commands: Record<string, PluginCliCommand> = {
    "background status": cliCommand({
      summary: "Show the background settings, active entry, and library size",
      options: { ...jsonOption },
      run: (input) =>
        asCliErrors(() => {
          const state = snapshot();
          const active = activeEntry(state);
          const settingsText = Object.entries(state.settings)
            .map(([key, value]) => `${key}=${String(value)}`)
            .join(" ");
          return reply(
            input.options.json,
            {
              settings: state.settings,
              activeId: state.activeId,
              active,
              libraryCount: state.library.length,
              libraryLimit: MAX_LIBRARY_ENTRIES,
            },
            [
              `Background: ${state.settings.enabled ? "enabled" : "disabled"}`,
              `Active: ${active === null ? "none" : describeEntry(active)}`,
              `Library: ${state.library.length} of ${MAX_LIBRARY_ENTRIES} entries`,
              `Settings: ${settingsText}`,
            ].join("\n"),
          );
        }),
    }),

    "background list": cliCommand({
      summary: "List the library, newest first; * marks the active entry",
      options: { ...jsonOption },
      run: (input) =>
        asCliErrors(() => {
          const state = snapshot();
          const library = state.library.map((entry) => ({
            ...entry,
            active: entry.id === state.activeId,
          }));
          return reply(
            input.options.json,
            { activeId: state.activeId, library },
            library.length === 0
              ? "The library is empty. Add one with `bb genui-next background add <url>`."
              : library
                  .map(
                    (entry) =>
                      `${entry.active ? "*" : " "} ${entry.id}  ${entry.name}  ${entry.kind}  ${formatBytes(entry.size)}`,
                  )
                  .join("\n"),
          );
        }),
    }),

    "background use": cliCommand({
      summary: "Make a library entry the active background",
      positionals: [
        { name: "entry", description: "Entry id or exact name", required: true },
      ],
      options: { ...jsonOption },
      run: (input) =>
        asCliErrors(() => {
          const entry = resolveEntry(input.positionals.entry);
          const state = service.setActive(entry.id);
          const active = activeEntry(state) ?? entry;
          return reply(
            input.options.json,
            { active },
            `Now using ${describeEntry(active)}`,
          );
        }),
    }),

    "background add": cliCommand({
      summary:
        "Download a video or image from a URL into the library and make it active",
      description:
        "Accepts MP4, WebM, PNG, JPEG, and WebP up to 64 MB, decided from the file's bytes. The server downloads the file once and stores it; private and local network addresses are refused.",
      positionals: [
        { name: "url", description: "An http or https URL", required: true },
      ],
      options: {
        name: {
          type: "string",
          description: "Library name, up to 120 characters (default: from the URL)",
        },
        ...jsonOption,
      },
      run: (input, ctx) =>
        asCliErrors(async () => {
          const state = await service.addFromUrl(
            {
              url: input.positionals.url,
              ...(input.options.name === undefined
                ? {}
                : { name: input.options.name }),
            },
            ctx.signal,
          );
          const added = activeEntry(state);
          if (added === null) throw new Error("The new background was not stored.");
          return reply(
            input.options.json,
            { added },
            `Added ${describeEntry(added)} and made it active.`,
          );
        }),
    }),

    "background rename": cliCommand({
      summary: "Rename a library entry",
      positionals: [
        { name: "entry", description: "Entry id or exact name", required: true },
        { name: "name", description: "New library name", required: true },
      ],
      options: { ...jsonOption },
      run: (input) => asCliErrors(() => {
        const entry = resolveEntry(input.positionals.entry);
        const name = input.positionals.name.trim();
        if (name.length === 0 || name.length > MAX_NAME_LENGTH) {
          throw new BackgroundError("invalid", `A name must hold 1 to ${MAX_NAME_LENGTH} characters.`);
        }
        const state = service.rename(entry.id, name);
        const renamed = state.library.find((item) => item.id === entry.id)!;
        return reply(input.options.json, { renamed }, `Renamed to ${describeEntry(renamed)}.`);
      }),
    }),

    "background remove": cliCommand({
      summary: "Delete a library entry; removing the active entry leaves no background",
      positionals: [
        { name: "entry", description: "Entry id or exact name", required: true },
      ],
      options: { ...jsonOption },
      run: (input) =>
        asCliErrors(() => {
          const entry = resolveEntry(input.positionals.entry);
          service.remove(entry.id);
          return reply(
            input.options.json,
            { removed: entry },
            `Removed ${describeEntry(entry)}.`,
          );
        }),
    }),

    "background enable": cliCommand({
      summary: "Turn the background on",
      options: { ...jsonOption },
      run: (input) =>
        asCliErrors(() => {
          const state = service.updateSettings({ enabled: true });
          return reply(input.options.json, { settings: state.settings }, "Background enabled.");
        }),
    }),

    "background disable": cliCommand({
      summary: "Turn the background off; the library is kept",
      options: { ...jsonOption },
      run: (input) =>
        asCliErrors(() => {
          const state = service.updateSettings({ enabled: false });
          return reply(input.options.json, { settings: state.settings }, "Background disabled.");
        }),
    }),

    "background set": cliCommand({
      summary: "Change one setting",
      description: `Keys: ${SETTING_KEYS.join(", ")}. See the genui-next skill for each key's values.`,
      positionals: [
        { name: "key", description: "Setting name", required: true },
        { name: "value", description: "New value", required: true },
      ],
      options: { ...jsonOption },
      run: (input) =>
        asCliErrors(() => {
          const key = input.positionals.key;
          if (!(SETTING_KEYS as string[]).includes(key)) {
            throw new PluginCliError(`Unknown setting "${key}".`, {
              code: "unknown_key",
              hint: `Valid keys: ${SETTING_KEYS.join(", ")}.`,
            });
          }
          const settingKey = key as keyof Settings;
          const parsed = settingsPatchSchema.safeParse({
            [settingKey]: parseSettingValue(settingKey, input.positionals.value),
          });
          if (!parsed.success) {
            const issue = parsed.error.issues[0];
            throw new BackgroundError(
              "invalid",
              `Invalid value for ${key}: ${issue?.message ?? "not accepted"}.`,
            );
          }
          const state = service.updateSettings(parsed.data);
          return reply(
            input.options.json,
            { settings: state.settings },
            `${key} = ${String(state.settings[settingKey])}`,
          );
        }),
    }),

    "background reset": cliCommand({
      summary: "Restore every setting to its default; the library and active entry are kept",
      options: { ...jsonOption },
      run: (input) =>
        asCliErrors(() => {
          const state = service.reset();
          return reply(input.options.json, { settings: state.settings }, "Settings reset to defaults.");
        }),
    }),
  };

  return { commands, hasher };
}
