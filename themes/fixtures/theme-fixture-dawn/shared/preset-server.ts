// The shared theme server: a theme package's whole server entry. It registers
// one discoverable, read-only RPC method, `preset.get({themeId})`, answering
// for each local theme id the package's manifest declares (package.json →
// bb.themes) with a versioned envelope: `ok` with the preset, `none` for a
// palette without one, or `unavailable` with a stable reason and the path at
// fault.
//
// Presets are checked against the GenUI Next contract the theme vendors
// (contract/preset.schema.json and contract/preset-envelope.schema.json), not
// against GenUI Next's code, so a theme never depends on the engine to load.
// Invalid installed data never throws: the package still loads, BB still
// applies each palette's CSS from the manifest, the bad palette answers
// `unavailable`, and its siblings answer as usual. Author CI is where an
// invalid preset should fail (see themes/fixtures for the checks).
//
// Theme packages copy this directory. It imports only zod and the plugin SDK.
// A package must hold its own copy of this directory and of contract/, and
// declare zod and @get-bb/plugin-sdk as dependencies; the fixtures under
// themes/fixtures reach both through parent paths and build only inside this
// repository (see themes/fixtures/README.md).
import { defineRpcContract, type BbPluginApi } from "@get-bb/plugin-sdk";
import { z } from "zod";

/** The envelope major this server writes. */
export const ENVELOPE_VERSION = 1;

/** BB's manifest theme id rule; mirrors the vendored schemas' themeId. */
const LOCAL_THEME_ID = /^[a-zA-Z0-9][a-zA-Z0-9._-]*$/;
const LOCAL_THEME_ID_MAX = 64;
const isLocalThemeId = (value: unknown): value is string =>
  typeof value === "string" && value.length <= LOCAL_THEME_ID_MAX && LOCAL_THEME_ID.test(value);

export type PresetEnvelope =
  | { envelopeVersion: typeof ENVELOPE_VERSION; themeId: string; status: "ok"; preset: Record<string, unknown> }
  | { envelopeVersion: typeof ENVELOPE_VERSION; themeId: string; status: "none" }
  | {
      envelopeVersion: typeof ENVELOPE_VERSION;
      themeId: string;
      status: "unavailable";
      reason: string;
      path?: string;
      message?: string;
    };

type Issue = z.core.$ZodIssue;

/**
 * A validation issue's dotted path. An unknown key names the key itself. A
 * union failure names the field inside the one branch whose shape matched (a
 * clip with a bad `file` is at `clip.file`), and the value itself when no
 * branch or several did. Zod schemas and schemas read from JSON Schema
 * (`oneOf`) give the same path.
 */
export function issuePath(issue: Issue): string {
  return faultOf(issue).path;
}

/** The innermost issue at fault, with its full dotted path. */
function faultOf(issue: Issue): { path: string; issue: Issue } {
  const path = issue.path.map(String);
  if (issue.code === "unrecognized_keys" && issue.keys.length > 0) return { path: [...path, issue.keys[0]!].join("."), issue };
  if (issue.code === "invalid_union") {
    const matched = issue.errors.filter((branch) => branch.length > 0 && branch.every((inner) => inner.path.length > 0));
    if (matched.length === 1) {
      const inner = faultOf(matched[0]![0]!);
      return { path: [...path, inner.path].filter((part) => part !== "").join("."), issue: inner.issue };
    }
  }
  return { path: path.join("."), issue };
}

/**
 * The answer for `themeId`. `installed` holds each supplied local id's preset
 * data (parsed JSON), or null for a palette without a preset; `schema` is the
 * strict preset validator. Never throws.
 */
export function answerPresetGet(
  schema: z.ZodType,
  installed: Readonly<Record<string, unknown>>,
  themeId: string,
): PresetEnvelope {
  const base = { envelopeVersion: ENVELOPE_VERSION, themeId } as const;
  // preset.get's input schema refuses such an id before the handler runs;
  // this answer is for direct callers.
  if (!isLocalThemeId(themeId)) {
    return { ...base, status: "unavailable", reason: "invalid_theme_id", message: `${JSON.stringify(themeId)} is not a local theme id.` };
  }
  if (!Object.hasOwn(installed, themeId) || installed[themeId] === undefined) {
    return { ...base, status: "unavailable", reason: "unknown_theme", message: `This package supplies no theme ${themeId}.` };
  }
  const data = installed[themeId];
  if (data === null) return { ...base, status: "none" };
  const result = schema.safeParse(data);
  if (!result.success) {
    const { path, issue } = faultOf(result.error.issues[0]!);
    return {
      ...base,
      status: "unavailable",
      reason: "invalid_preset",
      ...(path === "" ? {} : { path }),
      message: `${path === "" ? "The preset" : path}: ${issue.message}`,
    };
  }
  // Serve the data as written, not the parse result: a schema read from JSON
  // Schema fills in each leaf's `default`, which would turn a sparse preset
  // (omitted leaves inherit) into one that sets every leaf.
  const preset = data as Record<string, unknown>;
  if (preset.themeId !== themeId) {
    return {
      ...base,
      status: "unavailable",
      reason: "theme_mismatch",
      path: "themeId",
      message: `The preset filed under ${themeId} names ${String(preset.themeId)}.`,
    };
  }
  return { ...base, status: "ok", preset };
}

// ---- The server --------------------------------------------------------------

export interface PresetServerOptions {
  /** The package's package.json; its bb.themes list names the local ids. */
  manifest: unknown;
  /** Preset data per local id (parsed preset JSON). A declared id without an entry has no preset. */
  presets: Readonly<Record<string, unknown>>;
  /** The vendored GenUI Next contract. */
  contract: { preset: unknown; envelope: unknown };
}

/** The local theme ids a manifest declares, in order; ids that are not local are left out. */
export function manifestThemeIds(manifest: unknown): string[] {
  const themes = (manifest as { bb?: { themes?: unknown } } | null)?.bb?.themes;
  if (!Array.isArray(themes)) return [];
  return themes.map((theme) => (theme as { id?: unknown } | null)?.id).filter(isLocalThemeId);
}

/**
 * The schema without its `default` keywords. Zod fills a defaulted property in
 * while it parses, and the host returns the parsed output, so with defaults a
 * sparse preset (omitted leaves inherit) would arrive setting every leaf.
 */
export function withoutDefaults(schema: unknown): unknown {
  if (Array.isArray(schema)) return schema.map(withoutDefaults);
  if (typeof schema !== "object" || schema === null) return schema;
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(schema)) {
    if (key === "default") continue;
    if ((key === "properties" || key === "$defs" || key === "patternProperties") && typeof value === "object" && value !== null) {
      // Keys here are names, not keywords: a property may be called "default".
      out[key] = Object.fromEntries(Object.entries(value).map(([name, inner]) => [name, withoutDefaults(inner)]));
    } else {
      out[key] = withoutDefaults(value);
    }
  }
  return out;
}

function fromJsonSchema(schema: unknown, name: string): z.ZodType {
  try {
    return z.fromJSONSchema(withoutDefaults(schema) as never);
  } catch (error) {
    throw new Error(`The vendored ${name} schema could not be read: ${String(error)}`);
  }
}

/** The preset.get contract over the vendored schemas: a local theme id in, an envelope out. */
export function presetRpcContract(contract: PresetServerOptions["contract"]) {
  const preset = contract.preset as { properties?: { themeId?: unknown } };
  return defineRpcContract({
    "preset.get": {
      input: z.strictObject({ themeId: fromJsonSchema(preset.properties?.themeId, "preset themeId") as z.ZodType<string> }),
      output: fromJsonSchema(contract.envelope, "envelope") as z.ZodType<PresetEnvelope>,
    },
  });
}

/**
 * Registers preset.get for the package. Every declared id answers; an
 * invalid preset answers `unavailable` and is logged once here at load.
 */
export function registerPresetServer(bb: BbPluginApi, options: PresetServerOptions): void {
  const schema = fromJsonSchema(options.contract.preset, "preset");
  const ids = manifestThemeIds(options.manifest);
  const installed: Record<string, unknown> = {};
  for (const id of ids) installed[id] = Object.hasOwn(options.presets, id) ? options.presets[id] : null;
  for (const id of Object.keys(options.presets)) {
    if (!ids.includes(id)) bb.log.warn(`A preset is filed under ${id}, which package.json does not declare; it is never served.`);
  }
  const answers = new Map(ids.map((id) => [id, answerPresetGet(schema, installed, id)]));
  for (const [id, answer] of answers) {
    if (answer.status === "unavailable") bb.log.warn(`The preset for ${id} is unavailable (${answer.reason}): ${answer.message ?? ""}`);
  }
  bb.rpc.register(
    presetRpcContract(options.contract),
    { "preset.get": ({ themeId }) => answers.get(themeId) ?? answerPresetGet(schema, installed, themeId) },
    { experimental_discoverable: true, experimental_description: "The GenUI Next preset for one of this package's themes." },
  );
}

/** A theme package's server entry: `export default presetServer({...})`. */
export function presetServer(options: PresetServerOptions): (bb: BbPluginApi) => void {
  return (bb) => registerPresetServer(bb, options);
}
