// Fonts feature, server side: the /fonts/file route, the `fonts.*` RPC and the
// `bb genui-next fonts` CLI. Font bytes live in the plugin's SQLite database
// (store.ts); the role settings live in the appearance store, so a role write
// is one revision and every reader sees the same one.
//
// Every change commits a new seq before its signals (design §7). A role or
// switch write does through `tx.write`. A library add or remove writes the
// face and calls `tx.bumpSeq()` in one appearance transaction, the font
// store's write nesting in it as a savepoint, so a client already showing
// the old seq reads again. A download runs before that transaction, never
// in it.
//
// Theme presets reach the font store through stage.ts and promote.ts, which
// theme sync calls; resetting one role is `theme inherit fonts.<role>`.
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
import { APPEARANCE_CHANGED_CHANNEL } from "../appearance/model";
import { signalFeature } from "../appearance/signal";
import { openAppearanceStore } from "../appearance/server";
import type { AppearanceView, Tx, WriteOutcome } from "../appearance/store";
import type { LookupFn } from "../background/download";
import type { ServerFeatureRegistration } from "../server";
import { MAX_FONT_FACES, MAX_FONT_FILES, MAX_FONT_FILE_BYTES } from "./format";
import { FontError, addFontBytes, checkFace, downloadFont, removeFont } from "./library";
import { readLocalFont } from "./local-file";
import {
  FONTS_CHANGED_CHANNEL,
  FONT_ROLES,
  LIBRARY_PATH,
  fontsSettings,
  fontsSnapshotSchema,
  fontsUpdateInputSchema,
  fontsUpdateReplySchema,
  libraryDeclarationSchema,
  libraryFaceSchema,
  type FontRole,
  type FontsSettings,
  type FontsSnapshot,
  type FontsUpdateReply,
  type LibraryFace,
  type RoleResolution,
} from "./model";
import { resolveRoles } from "./resolve";
import { serveFont } from "./route";
import { listFaces } from "./store";

const faceInputShape = {
  family: z.string(),
  weight: z.union([z.string(), z.number()]).optional(),
  style: z.string().optional(),
};
const addInputSchema = z.strictObject({ url: z.string(), ...faceInputShape });

/** The base64 of a file at the library's size cap. */
const MAX_FONT_BASE64 = Math.ceil(MAX_FONT_FILE_BYTES / 3) * 4;
const BASE64 = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;
/** A font file the view read in the browser, sent whole: one call of at most ~11 MB of JSON. */
const addFileInputSchema = z.strictObject({ base64: z.string().min(1).max(MAX_FONT_BASE64), ...faceInputShape });
const addReplySchema = fontsSnapshotSchema.extend({ outcome: z.enum(["added", "exists"]), face: libraryFaceSchema });

export const rpcContract = defineRpcContract({
  "fonts.get": { input: z.null(), output: fontsSnapshotSchema },
  "fonts.updateSettings": { input: fontsUpdateInputSchema, output: fontsUpdateReplySchema },
  "fonts.addFromUrl": { input: addInputSchema, output: addReplySchema },
  "fonts.addFromFile": { input: addFileInputSchema, output: addReplySchema },
  "fonts.remove": { input: z.strictObject({ id: z.string() }), output: fontsSnapshotSchema },
});

const KEYS = fontsSettings.keys as readonly string[];
const path = (key: string) => `${fontsSettings.owner}.${key}`;

/** An expected refusal from the settings; library refusals are FontErrors. */
class SettingsError extends Error {
  constructor(
    readonly code: "invalid" | "unknown_key",
    message: string,
    readonly hint?: string,
  ) {
    super(message);
  }
}

function refused(outcome: Extract<WriteOutcome, { ok: false; code: "invalid" }>): SettingsError {
  const issue = outcome.issues[0];
  return new SettingsError("invalid", issue === undefined ? "Not accepted." : `${issue.path}: ${issue.message}`);
}

const HINTS: Partial<Record<string, string>> = {
  full: "Remove a face with `bb genui-next fonts remove <id>` (see `fonts list`).",
  not_found: "See `bb genui-next fonts list` for the ids.",
  unsupported_type: "Use a WOFF2, WOFF, TTF or OTF file.",
};

/** For `fonts add --file`: the path is read on the machine running BB's server, inside the command's working directory. */
const FILE_HINTS: Partial<Record<string, string>> = {
  ...HINTS,
  escape: "Run the command from the font's folder, or copy the file into this one.",
  not_found: "The path is read on the machine running BB's server, relative to the command's working directory.",
  not_a_file: "Give the path of a font file.",
  unavailable: "Try again once the file is no longer being written.",
  no_working_directory: "Run the command from a shell in the font's folder.",
};

export interface FontsServerDeps {
  download?: { fetch?: typeof fetch; lookup?: LookupFn; timeoutMs?: number };
  now?: () => number;
}

const jsonOption = { json: { type: "boolean" as const, description: "Emit machine-readable JSON" } };

export function registerFontsServer(bb: BbPluginApi, _shared?: unknown, deps: FontsServerDeps = {}): ServerFeatureRegistration {
  const db = bb.storage.database();
  const store = openAppearanceStore(bb);

  // ---- Route ----------------------------------------------------------------

  const fontRoute = (context: {
    req: { query(name: string): string | undefined; header(name: string): string | undefined; method: string };
  }) =>
    serveFont(db, {
      content: context.req.query("content"),
      method: context.req.method,
      ifNoneMatch: context.req.header("if-none-match") ?? null,
    });
  // The default auth: only this bb's own pages may fetch a font.
  bb.http.route("GET", "/fonts/file", fontRoute);
  bb.http.route("HEAD", "/fonts/file", fontRoute);

  // ---- Snapshot -------------------------------------------------------------

  /** Runs inside the store's read or write transaction, so the roles resolve against that revision's library. */
  function snapshotOf(view: AppearanceView): FontsSnapshot {
    const settings = Object.fromEntries(KEYS.map((key) => [key, view.values[path(key)]])) as FontsSettings;
    const declared = libraryDeclarationSchema.safeParse(view.values[LIBRARY_PATH]);
    const roles = resolveRoles(db, {
      roles: { sans: settings.sans, mono: settings.mono, terminal: settings.terminal },
      declared: declared.success ? declared.data : null,
      pluginId: bb.pluginId,
    });
    const library = listFaces(db).map(
      (face): LibraryFace => ({
        id: face.id,
        family: face.family,
        weight: face.weight,
        style: face.style,
        format: face.format,
        size: face.size,
        content: face.content,
        origin: face.origin,
        sourceUrl: face.sourceUrl,
        createdAt: face.createdAt,
      }),
    );
    const sources = Object.fromEntries(KEYS.map((key) => [key, view.sources[path(key)] ?? "default"]));
    return { settings, sources, roles, library, revision: view.revision, seq: view.seq, epoch: view.epoch, activationRev: view.activationRev };
  }

  /** One transaction; only a commit that changed something is signalled, after it commits. */
  function change<T>(body: (tx: Tx) => T): { value: T; snapshot: FontsSnapshot } {
    const result = store.transact(body, snapshotOf);
    if (result.changed) {
      const signal = { seq: result.view.seq, epoch: result.view.epoch };
      signalFeature(bb, [FONTS_CHANGED_CHANNEL, APPEARANCE_CHANGED_CHANNEL], signal);
    }
    return { value: result.value, snapshot: result.view };
  }

  const get = (): FontsSnapshot => store.read(snapshotOf);

  /** A patch, checked against `expected` when given; a stale basis answers with the conflict. */
  function update(patch: Partial<FontsSettings>, expected?: { epoch: string; revision: number }): FontsUpdateReply {
    const set = Object.fromEntries(
      Object.entries(patch)
        .filter(([, value]) => value !== undefined)
        .map(([key, value]) => [path(key), value]),
    );
    const { value: outcome, snapshot } = change((tx) => tx.write({ expected: expected ?? null, set, cause: "edit" }));
    if (outcome.ok) return snapshot;
    if (outcome.code === "invalid") throw refused(outcome);
    return { ...snapshot, conflict: { reason: outcome.reason, conflicts: outcome.conflicts } };
  }

  type FaceFields = { family: string; weight?: string | number | undefined; style?: string | undefined };
  const faceOf = (input: FaceFields) => ({ family: input.family, weight: input.weight ?? 400, style: input.style ?? "normal" });

  /** Adds bytes in hand in one transaction: the library's sniff, caps and content addressing, and a new seq when added. */
  function addBytes(face: ReturnType<typeof faceOf>, bytes: Buffer, source: { source: "url" | "file"; sourceUrl: string | null }) {
    const { value, snapshot } = change((tx) => {
      const result = addFontBytes(db, { ...face, bytes, ...source }, deps.now === undefined ? {} : { now: deps.now });
      if (result.outcome === "added") tx.bumpSeq();
      return result;
    });
    const added = snapshot.library.find((entry) => entry.id === value.face.id);
    if (added === undefined) throw new Error("The added face is not in the library.");
    return { ...snapshot, outcome: value.outcome, face: added };
  }

  async function add(input: z.infer<typeof addInputSchema>) {
    const face = faceOf(input);
    const { bytes, finalUrl } = await downloadFont({ ...face, url: input.url }, deps);
    return addBytes(face, bytes, { source: "url", sourceUrl: finalUrl });
  }

  /** A file the view read; checked face first, so a bad family is refused before the bytes are decoded. */
  function addFile(input: z.infer<typeof addFileInputSchema>) {
    const face = faceOf(input);
    checkFace(face);
    if (!BASE64.test(input.base64)) throw new FontError("unsupported_type", "The file did not arrive intact. Choose it again.");
    return addBytes(face, Buffer.from(input.base64, "base64"), { source: "file", sourceUrl: null });
  }

  /** A file named on the command line, read inside the command's working directory (local-file.ts). */
  async function addPath(input: FaceFields & { path: string }, cwd: string | undefined) {
    const face = faceOf(input);
    checkFace(face);
    return addBytes(face, await readLocalFont(cwd, input.path), { source: "file", sourceUrl: null });
  }

  function remove(id: string): FontsSnapshot {
    return change((tx) => {
      removeFont(db, id);
      tx.bumpSeq();
    }).snapshot;
  }

  const asRefusals = async <T>(body: () => T | Promise<T>): Promise<T> => {
    try {
      return await body();
    } catch (error) {
      if (error instanceof FontError) {
        // The SDK's codes are coarse; the font reason rides along as an issue, as background's do.
        const code = error.reason === "not_found" ? "not_found" : error.reason === "full" ? "conflict" : "invalid";
        throw new experimental_PluginRpcRefusal({ code, message: error.message, issues: [{ message: error.reason, path: ["reason"] }] });
      }
      if (error instanceof SettingsError) throw new experimental_PluginRpcRefusal({ code: "invalid", message: error.message, issues: [] });
      throw error;
    }
  };

  bb.rpc.register(rpcContract, {
    "fonts.get": () => get(),
    "fonts.updateSettings": ({ expected, ...patch }) => asRefusals(() => update(patch, expected)),
    "fonts.addFromUrl": (input) => asRefusals(() => add(input)),
    "fonts.addFromFile": (input) => asRefusals(() => addFile(input)),
    "fonts.remove": ({ id }) => asRefusals(() => remove(id)),
  });

  // ---- CLI ------------------------------------------------------------------

  const asCliErrors = async (body: () => PluginCliResult | Promise<PluginCliResult>, hints = HINTS): Promise<PluginCliResult> => {
    try {
      return await body();
    } catch (error) {
      if (error instanceof FontError) {
        const hint = hints[error.reason];
        throw new PluginCliError(error.message, { code: error.reason, ...(hint === undefined ? {} : { hint }) });
      }
      if (error instanceof SettingsError) {
        throw new PluginCliError(error.message, { code: error.code, ...(error.hint === undefined ? {} : { hint: error.hint }) });
      }
      throw error;
    }
  };

  const reply = (json: boolean, value: unknown, text: string): PluginCliResult => ({
    exitCode: 0,
    stdout: json ? JSON.stringify(value) : text,
  });

  const resolutionText = (resolution: RoleResolution): string => {
    switch (resolution.kind) {
      case "bb":
        return "BB default";
      case "library":
        return `library (${resolution.faces.length} face${resolution.faces.length === 1 ? "" : "s"})`;
      case "system":
        return resolution.declared ? "system font, declared by the theme" : "system font";
    }
  };

  const faceText = (face: LibraryFace) =>
    `${face.id}  ${face.family}  ${face.weight} ${face.style}  ${face.format} ${Math.ceil(face.size / 1024)} KB  ${face.origin === null ? "yours" : `theme ${face.origin}`}`;

  const statusText = (snapshot: FontsSnapshot) => {
    const files = new Set(snapshot.library.map((face) => face.content)).size;
    return [
      `Fonts: ${snapshot.settings.enabled ? "enabled" : "disabled"}`,
      ...FONT_ROLES.map(
        (role) =>
          `${role}: ${snapshot.settings[role] ?? "BB default"} (${snapshot.sources[role]}) → ${resolutionText(snapshot.roles[role])}`,
      ),
      `Library: ${snapshot.library.length} of ${MAX_FONT_FACES} faces, ${files} of ${MAX_FONT_FILES} files`,
    ].join("\n");
  };

  const commands: Record<string, PluginCliCommand> = {
    "fonts status": cliCommand({
      summary: "Show the font roles, where each comes from and what it resolves to",
      options: { ...jsonOption },
      run: (input) => asCliErrors(() => {
        const snapshot = get();
        return reply(input.options.json, snapshot, statusText(snapshot));
      }),
    }),

    "fonts list": cliCommand({
      summary: "List the faces in the font library",
      options: { ...jsonOption },
      run: (input) => asCliErrors(() => {
        const { library } = get();
        return reply(input.options.json, library, library.length === 0 ? "The font library is empty." : library.map(faceText).join("\n"));
      }),
    }),

    "fonts add": cliCommand({
      summary: "Add a font face from a URL or a local file (WOFF2, WOFF, TTF or OTF, up to 8 MiB)",
      description:
        "Give a URL, or --file with a path inside the command's working directory. The file is read on the machine running BB's server; a path outside the working directory is refused.",
      positionals: [{ name: "url", description: "An http or https URL (or use --file)" }],
      options: {
        ...jsonOption,
        file: { type: "string" as const, description: "A font file inside the working directory, instead of a URL" },
        family: { type: "string" as const, description: "The family name the role pickers show", required: true },
        weight: { type: "string" as const, description: "1–1000, or a range such as \"100 900\" (default 400)" },
        style: { type: "string" as const, description: "normal or italic (default normal)" },
      },
      run: (input, ctx) => {
        const url = input.positionals.url;
        const file = input.options.file;
        const face = {
          family: input.options.family,
          ...(input.options.weight === undefined ? {} : { weight: input.options.weight }),
          ...(input.options.style === undefined ? {} : { style: input.options.style }),
        };
        return asCliErrors(
          async () => {
            if ((url === undefined) === (file === undefined)) {
              throw new SettingsError("invalid", "Give a URL or --file, not both.", "`bb genui-next fonts add <url> --family <name>` or `bb genui-next fonts add --file <path> --family <name>`.");
            }
            const answer = file === undefined ? await add({ url: url!, ...face }) : await addPath({ path: file, ...face }, ctx.cwd);
            const text = `${answer.outcome === "added" ? "Added" : "Already in the library"}: ${faceText(answer.face)}`;
            return reply(input.options.json, { outcome: answer.outcome, face: answer.face }, text);
          },
          file === undefined ? HINTS : FILE_HINTS,
        );
      },
    }),

    "fonts remove": cliCommand({
      summary: "Remove a face from the font library; its file goes when no other face uses it",
      positionals: [{ name: "id", description: "The face id (see `fonts list`)", required: true }],
      options: { ...jsonOption },
      run: (input) => asCliErrors(() => {
        const snapshot = remove(input.positionals.id);
        return reply(input.options.json, { library: snapshot.library }, `Removed ${input.positionals.id}.`);
      }),
    }),

    "fonts set": cliCommand({
      summary: "Set a role's family (sans, mono or terminal; `default` for BB's), or the switch `enabled`",
      description: `Keys: ${KEYS.join(", ")}. A role takes a family name or default; enabled takes on/off. Reset a role to the layer below with \`bb genui-next theme inherit fonts.<role>\`.`,
      positionals: [
        { name: "key", description: "sans, mono, terminal or enabled", required: true },
        { name: "value", description: "A family name, default, or on/off", required: true },
      ],
      options: { ...jsonOption },
      run: (input) =>
        asCliErrors(() => {
          const key = input.positionals.key;
          if (!KEYS.includes(key)) {
            throw new SettingsError("unknown_key", `Unknown fonts setting "${key}".`, `Valid settings: ${KEYS.join(", ")}.`);
          }
          const parsed = fontsSettings.parseText(key, input.positionals.value);
          if (!parsed.ok) throw new SettingsError("invalid", parsed.message);
          const checked = fontsSettings.patchSchema.safeParse({ [key]: parsed.value });
          if (!checked.success) {
            throw new SettingsError("invalid", `Invalid value for ${key}: ${checked.error.issues[0]?.message ?? "not accepted"}.`);
          }
          const snapshot = update(checked.data);
          const value = snapshot.settings[key as keyof FontsSettings];
          const shown = value === null ? "BB default" : String(value);
          const role = (FONT_ROLES as readonly string[]).includes(key) ? (key as FontRole) : null;
          return reply(
            input.options.json,
            { settings: snapshot.settings, ...(role === null ? {} : { role: snapshot.roles[role] }) },
            role === null ? `${key} = ${shown}` : `${key} = ${shown} → ${resolutionText(snapshot.roles[role])}`,
          );
        }),
    }),

    "fonts enable": cliCommand({
      summary: "Turn the font overlay on; each role keeps its family",
      options: { ...jsonOption },
      run: (input) => asCliErrors(() => reply(input.options.json, { settings: update({ enabled: true }).settings }, "Fonts enabled.")),
    }),

    "fonts disable": cliCommand({
      summary: "Turn the font overlay off; BB's own fonts show",
      options: { ...jsonOption },
      run: (input) => asCliErrors(() => reply(input.options.json, { settings: update({ enabled: false }).settings }, "Fonts disabled.")),
    }),
  };

  return { commands };
}
