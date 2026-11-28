// Background feature, server side: storage, RPC, the /media route, and the
// `bb genui-next background` CLI. Media bytes live in the plugin's own SQLite
// database as BLOBs; kv is capped at 256 KB per value, so it cannot hold them.
import { randomBytes } from "node:crypto";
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
import {
  downloadMedia,
  parseDownloadUrl,
  type LookupFn,
} from "./download";
import { SNIFF_BYTES, serveMedia, sniffMedia } from "./media";
import {
  BACKGROUND_CHANGED_CHANNEL,
  BackgroundError,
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
  settingsSchema,
  snapshotSchema,
  type MediaInfo,
  type MediaKind,
  type Settings,
  type SettingsPatch,
  type Snapshot,
} from "./model";

const emptyInput = z.null();
const idInput = z.strictObject({ id: z.string() });

export const rpcContract = defineRpcContract({
  "background.get": { input: emptyInput, output: snapshotSchema },
  "background.updateSettings": { input: settingsPatchSchema, output: snapshotSchema },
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

function parseSettingValue(key: keyof Settings, raw: string): unknown {
  const reference = DEFAULT_SETTINGS[key];
  if (typeof reference === "boolean") {
    const text = raw.trim().toLowerCase();
    if (["true", "on", "yes", "1"].includes(text)) return true;
    if (["false", "off", "no", "0"].includes(text)) return false;
    throw new BackgroundError("invalid", `${key} must be true or false.`);
  }
  if (typeof reference === "number") {
    const value = Number(raw);
    if (raw.trim() === "" || !Number.isFinite(value)) {
      throw new BackgroundError("invalid", `${key} must be a number.`);
    }
    return value;
  }
  return raw;
}

export function registerBackgroundServer(
  bb: BbPluginApi,
  deps: BackgroundDeps = {},
): ServerFeatureRegistration {
  // Tables come from features/migrations.ts, which server.ts runs first.
  const db = bb.storage.database();

  const lifecycle = new AbortController();
  bb.onDispose(() => lifecycle.abort());
  const now = deps.now ?? Date.now;

  // ---- State -------------------------------------------------------------

  function readState(): { settings: Settings; activeId: string | null } {
    const row = db
      .prepare("SELECT settings, active_id FROM background_state WHERE id = 1")
      .get() as { settings: string; active_id: string | null } | undefined;
    if (row === undefined) {
      return { settings: { ...DEFAULT_SETTINGS }, activeId: null };
    }
    let stored: unknown = {};
    try {
      stored = JSON.parse(row.settings);
    } catch {
      // A corrupt row falls back to the defaults.
    }
    const known = Object.fromEntries(
      Object.entries(typeof stored === "object" && stored !== null ? stored : {})
        .filter(([key]) => (SETTING_KEYS as string[]).includes(key)),
    );
    const parsed = settingsSchema.safeParse({ ...DEFAULT_SETTINGS, ...known });
    return {
      settings: parsed.success ? parsed.data : { ...DEFAULT_SETTINGS },
      activeId: row.active_id,
    };
  }

  function writeState(settings: Settings, activeId: string | null): void {
    db.prepare(
      `INSERT INTO background_state (id, settings, active_id) VALUES (1, ?, ?)
       ON CONFLICT(id) DO UPDATE SET settings = excluded.settings, active_id = excluded.active_id`,
    ).run(JSON.stringify(settings), activeId);
  }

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

  function snapshot(): Snapshot {
    const { settings, activeId } = readState();
    const library = listLibrary();
    return {
      settings,
      activeId: library.some((entry) => entry.id === activeId) ? activeId : null,
      library,
    };
  }

  /** Every mutation ends here: read the result, then tell every client. */
  function commit(): Snapshot {
    const result = snapshot();
    bb.realtime.publish(BACKGROUND_CHANGED_CHANNEL, null);
    return result;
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

    updateSettings(patch: SettingsPatch): Snapshot {
      const { settings, activeId } = readState();
      const next = settingsSchema.parse({ ...settings, ...patch });
      writeState(next, activeId);
      return commit();
    },

    setActive(id: string | null): Snapshot {
      if (id !== null) {
        const found = db
          .prepare("SELECT 1 AS found FROM background_media WHERE id = ?")
          .get(id);
        if (found === undefined) {
          throw new BackgroundError("not_found", "No background has that id.");
        }
      }
      const { settings } = readState();
      writeState(settings, id);
      return commit();
    },

    rename(id: string, name: string): Snapshot {
      const result = db
        .prepare("UPDATE background_media SET name = ? WHERE id = ?")
        .run(name, id);
      if (result.changes === 0) {
        throw new BackgroundError("not_found", "No background has that id.");
      }
      return commit();
    },

    remove(id: string): Snapshot {
      const removeRow = db.transaction(() => {
        const result = db
          .prepare("DELETE FROM background_media WHERE id = ?")
          .run(id);
        if (result.changes === 0) {
          throw new BackgroundError("not_found", "No background has that id.");
        }
        db.prepare(
          "UPDATE background_state SET active_id = NULL WHERE active_id = ?",
        ).run(id);
      });
      removeRow();
      return commit();
    },

    reset(): Snapshot {
      writeState({ ...DEFAULT_SETTINGS }, readState().activeId);
      return commit();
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
      const explicitName = input.name?.trim().slice(0, MAX_NAME_LENGTH) ?? "";
      const insert = db.transaction(() => {
        // Another add may have finished while this download ran.
        assertRoom();
        const name =
          explicitName !== ""
            ? explicitName
            : (nameFromUrl(result.finalUrl) ?? `Background ${libraryCount() + 1}`);
        db.prepare(
          `INSERT INTO background_media
             (id, name, kind, mime, size, bytes, source, source_url, created_at)
           VALUES (?, ?, ?, ?, ?, ?, 'url', ?, ?)`,
        ).run(
          id,
          name,
          result.media.kind,
          result.media.mime,
          result.bytes.byteLength,
          result.bytes,
          pasted.href,
          now(),
        );
        writeState(readState().settings, id);
      });
      insert();
      return commit();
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
      const chunks = db.prepare("SELECT bytes FROM background_upload_chunk WHERE upload_id = ? ORDER BY chunk_index")
        .all(uploadId) as { bytes: Buffer }[];
      const bytes = Buffer.concat(chunks.map((chunk) => chunk.bytes));
      const media = sniffMedia(bytes.subarray(0, SNIFF_BYTES));
      if (media === null) {
        // Nothing here can become a background; free the space.
        db.prepare("DELETE FROM background_upload WHERE id = ?").run(uploadId);
        throw new BackgroundError(
          "unsupported_type",
          "That file isn't a supported type. GenUI Next accepts MP4, WebM, PNG, JPEG, and WebP.",
        );
      }
      const id = randomBytes(12).toString("hex");
      const move = db.transaction(() => {
        assertRoom();
        const name =
          upload.name !== "" ? upload.name : `Background ${libraryCount() + 1}`;
        db.prepare(
          `INSERT INTO background_media
             (id, name, kind, mime, size, bytes, source, source_url, created_at)
           VALUES (?, ?, ?, ?, ?, ?, 'upload', NULL, ?)`,
        ).run(id, name, media.kind, media.mime, bytes.length, bytes, now());
        db.prepare("DELETE FROM background_upload WHERE id = ?").run(uploadId);
        writeState(readState().settings, id);
      });
      move();
      return commit();
    },
  };

  // ---- RPC ----------------------------------------------------------------

  bb.rpc.register(rpcContract, {
    "background.get": () => service.get(),
    "background.updateSettings": (patch) => asRefusals(() => service.updateSettings(patch)),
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

  return { commands };
}
