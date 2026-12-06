// The caller's side of `preset.get`: what GenUI Next accepts from a theme and
// how it reads it.
//
// - presetAnswerSchema: the outputSchema for bb.sdk.plugins.callRpc. It takes
//   any JSON object (a version 1 envelope, a newer one, a legacy unwrapped
//   version 1 preset, or a malformed answer) and keeps every field at every
//   depth, so nothing is lost before readPresetAnswer, which names the fault.
// - readPresetCall: makes the call and reads a failed one by its RPC error
//   code (CALL_FAILURES): no preset method, a broken answer, a refused call,
//   or an unreachable supplier.
// - readPresetAnswer: one versioned result, ok, none or unavailable, and never
//   throws. Known values are checked strictly: a mismatched theme id, a bad
//   known type, or an unsupported envelope or preset major makes the whole
//   answer unavailable. Unknown optional paths are lenient: each is reported
//   as unsupported and the supported paths still apply.
//
// A version 1 preset is adapted to the version 2 form first (adaptV1). The
// only difference that matters is null for an asset that declares
// `v1NullMeansOmitted` (the background clip): version 1 used null for "no
// clip", so it is read as omitted, while a version 2 null clears.
//
// Shared by the server and the app bundle: no Node or SDK runtime imports.
import { z } from "zod";
import {
  ENVELOPE_VERSION,
  familyEntries,
  FamilyNode,
  isLocalThemeId,
  ownerTrees,
  PRESET_VERSION,
  type LeafValues,
  type Preset,
  type PresetAsset,
  type PresetSection,
  presetFromValues,
  registryLookup,
  type SettingsTree,
} from "./contract";
import type { AnySettingsGroup } from "./descriptor";

/**
 * The settings groups, sections and asset declarations a reader checks a
 * preset against. The engine's is `presetContract` in features/settings.ts.
 * Sections are required: a reader without them would report a theme's
 * section settings (generative UI) as unsupported.
 */
export interface PresetContract {
  groups: readonly AnySettingsGroup[];
  assets: readonly PresetAsset[];
  sections: readonly PresetSection[];
}

const LEGACY_VERSION = 1;
const REASON = /^[a-z][a-z0-9_]*$/;

// ---- Transport -------------------------------------------------------------------

/**
 * The outputSchema for `preset.get`: any JSON object, every field kept. It
 * refuses nothing an envelope could be, because a refusal here makes callRpc
 * throw and loses the reason and path readPresetAnswer would give. The answer
 * shapes are the contract's PresetEnvelope and a legacy version 1 preset.
 */
export const presetAnswerSchema = z.record(z.string(), z.json());

export type PresetAnswer = z.infer<typeof presetAnswerSchema>;

// ---- Results ---------------------------------------------------------------------

export type UnavailableReason =
  /** The requested id is not a local manifest theme id. */
  | "invalid_theme_id"
  /** The answer is not an envelope or a legacy preset, or an envelope field is wrong. */
  | "invalid_envelope"
  | "unsupported_envelope_version"
  /** The envelope or the preset names another theme than the one requested. */
  | "theme_mismatch"
  | "unsupported_version"
  /** A known path holds a value its schema refuses. */
  | "invalid_preset"
  /** The theme answered unavailable itself; see supplierReason. */
  | "supplier"
  /** The theme is loaded but has no preset.get (a CSS-only palette): the caller treats it as plain. Not retried. */
  | "no_preset_method"
  /** The supplier or the host refused the call itself (input, permission, origin). Not retried. */
  | "call_refused"
  /** The supplier is not loaded, is gone, failed or did not answer this time. Retried. */
  | "supplier_unreachable";

export type PresetReading =
  | {
      status: "ok";
      themeId: string;
      source: "v1" | "v2";
      /** The validated, supported preset: sparse, in registry order. What the digest hashes. */
      preset: Preset;
      /** The leaves the preset sets, by leaf path. */
      values: LeafValues;
      /** The asset declarations the preset sets, by key; null clears. An omitted key inherits. */
      assets: Readonly<Record<string, unknown>>;
      /** Preset paths no registered leaf or declaration knows, dotted; sorted. */
      unsupported: Array<{ path: string }>;
      /** The preset as received in its version 2 form, unknown fields kept. */
      document: Readonly<Record<string, unknown>>;
    }
  | { status: "none"; themeId: string }
  | {
      status: "unavailable";
      themeId: string;
      reason: UnavailableReason;
      /** Where in the answer, dotted; for `supplier`, the theme's own path. */
      path?: string;
      message: string;
      supplierReason?: string;
      /** For a failed call, the RPC error code it was read from. */
      callCode?: string;
    };

type Unavailable = Extract<PresetReading, { status: "unavailable" }>;

class Refusal extends Error {
  constructor(
    readonly reason: UnavailableReason,
    readonly path: string | undefined,
    message: string,
    readonly supplierReason?: string,
  ) {
    super(message);
  }
}

function refuse(reason: UnavailableReason, path: string | undefined, message: string, supplierReason?: string): never {
  throw new Refusal(reason, path, message, supplierReason);
}

type JsonRecord = Record<string, unknown>;
const isRecord = (value: unknown): value is JsonRecord =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const join = (prefix: string, key: string) => (prefix === "" ? key : `${prefix}.${key}`);

// ---- Reading -----------------------------------------------------------------------

/**
 * Reads a theme's answer to `preset.get({themeId: requested})`. Never throws:
 * anything that cannot be applied is `unavailable` with a stable reason.
 */
export function readPresetAnswer(contract: PresetContract, requested: string, answer: unknown): PresetReading {
  try {
    if (!isLocalThemeId(requested)) {
      refuse("invalid_theme_id", undefined, `${JSON.stringify(requested)} is not a local theme id.`);
    }
    return readAnswer(contract, requested, answer);
  } catch (error) {
    if (!(error instanceof Refusal)) {
      // Not reachable with JSON input; kept so the reader never throws.
      return { status: "unavailable", themeId: requested, reason: "invalid_envelope", message: String(error) };
    }
    const unavailable: Unavailable = { status: "unavailable", themeId: requested, reason: error.reason, message: error.message };
    if (error.path !== undefined) unavailable.path = error.path;
    if (error.supplierReason !== undefined) unavailable.supplierReason = error.supplierReason;
    return unavailable;
  }
}

/**
 * How a failed call is read, by the RPC error code bb.sdk.plugins.callRpc
 * rejects with (experimental_PluginRpcCallError.code). Only
 * `supplier_unreachable` says nothing about the theme, so only it is retried;
 * the rest fail the same way until the theme changes. A code not listed here
 * (a newer one) and a failure without a code (an abort, a timeout) are
 * `supplier_unreachable`.
 */
export const CALL_FAILURES: Readonly<Record<string, Exclude<UnavailableReason, "invalid_theme_id" | "supplier">>> = {
  unknown_method: "no_preset_method",
  invalid_output: "invalid_envelope",
  invalid_response: "invalid_envelope",
  non_json_result: "invalid_envelope",
  invalid_input: "call_refused",
  invalid_json: "call_refused",
  invalid: "call_refused",
  forbidden: "call_refused",
  not_found: "call_refused",
  conflict: "call_refused",
  invalid_caller: "call_refused",
  forbidden_origin: "call_refused",
  unsupported_media_type: "call_refused",
  plugin_not_found: "supplier_unreachable",
  plugin_not_running: "supplier_unreachable",
  transport_error: "supplier_unreachable",
  handler_error: "supplier_unreachable",
  unknown_error: "supplier_unreachable",
};

/** A failed call's reading. The error's shape is read, not its class, so this module needs no SDK runtime. */
function readCallFailure(requested: string, error: unknown): Unavailable {
  const message = error instanceof Error ? error.message : String(error);
  const code = isRecord(error) && typeof error.code === "string" ? error.code : undefined;
  if (code === undefined) return { status: "unavailable", themeId: requested, reason: "supplier_unreachable", message };
  const reason = Object.hasOwn(CALL_FAILURES, code) ? CALL_FAILURES[code]! : "supplier_unreachable";
  const reading: Unavailable = { status: "unavailable", themeId: requested, reason, message, callCode: code };
  if (reason === "invalid_envelope" && isRecord(error) && Array.isArray(error.issues)) {
    const path = (error.issues[0] as { path?: unknown } | undefined)?.path;
    if (Array.isArray(path) && path.length > 0) reading.path = path.map(String).join(".");
  }
  return reading;
}

/**
 * Calls `preset.get` through `call` (bb.sdk.plugins.callRpc with
 * presetAnswerSchema) and reads the answer, or the failure (CALL_FAILURES).
 */
export async function readPresetCall(
  contract: PresetContract,
  requested: string,
  call: () => Promise<unknown>,
): Promise<PresetReading> {
  if (!isLocalThemeId(requested)) return readPresetAnswer(contract, requested, undefined);
  let answer: unknown;
  try {
    answer = await call();
  } catch (error) {
    return readCallFailure(requested, error);
  }
  return readPresetAnswer(contract, requested, answer);
}

function readAnswer(contract: PresetContract, requested: string, answer: unknown): PresetReading {
  if (!isRecord(answer)) return refuse("invalid_envelope", undefined, "The answer is not a JSON object.");
  if (!Object.hasOwn(answer, "envelopeVersion")) {
    if (Object.hasOwn(answer, "version") && answer.version === LEGACY_VERSION) {
      return readPreset(contract, requested, adaptV1(contract, answer), "v1", "");
    }
    return refuse(
      "invalid_envelope",
      Object.hasOwn(answer, "version") ? "envelopeVersion" : undefined,
      "The answer is neither an envelope nor an unwrapped version 1 preset.",
    );
  }

  const version = answer.envelopeVersion;
  if (typeof version !== "number" || !Number.isInteger(version)) {
    refuse("invalid_envelope", "envelopeVersion", "The envelope version is not an integer.");
  }
  if (version !== ENVELOPE_VERSION) {
    refuse("unsupported_envelope_version", "envelopeVersion", `Envelope version ${version} is not supported.`);
  }
  if (typeof answer.themeId !== "string") refuse("invalid_envelope", "themeId", "The envelope names no theme.");
  if (answer.themeId !== requested) {
    refuse("theme_mismatch", "themeId", `The envelope is for ${JSON.stringify(answer.themeId)}, not ${JSON.stringify(requested)}.`);
  }

  switch (answer.status) {
    case "none":
      return { status: "none", themeId: requested };
    case "unavailable": {
      if (typeof answer.reason !== "string" || !REASON.test(answer.reason)) {
        refuse("invalid_envelope", "reason", "An unavailable answer needs a stable, lower snake case reason.");
      }
      const reason = answer.reason as string;
      const message = typeof answer.message === "string" && answer.message !== "" ? answer.message : `The theme reports ${reason}.`;
      return refuse("supplier", typeof answer.path === "string" && answer.path !== "" ? answer.path : undefined, message, reason);
    }
    case "ok":
      if (!isRecord(answer.preset)) return refuse("invalid_envelope", "preset", "An ok answer needs a preset object.");
      return readPreset(contract, requested, answer.preset, "v2", "preset");
    default:
      return refuse("invalid_envelope", "status", `Status ${JSON.stringify(answer.status)} is not ok, none or unavailable.`);
  }
}

/** A version 1 preset in its version 2 form: a null for a `v1NullMeansOmitted` asset is dropped. */
function adaptV1(contract: PresetContract, legacy: JsonRecord): JsonRecord {
  const adapted: JsonRecord = { ...legacy, version: PRESET_VERSION };
  for (const asset of contract.assets) {
    if (asset.v1NullMeansOmitted === true && Object.hasOwn(adapted, asset.key) && adapted[asset.key] === null) {
      delete adapted[asset.key];
    }
  }
  return adapted;
}

/** Most levels an unknown subtree is walked; deeper, the rest is one path. */
const MAX_UNKNOWN_DEPTH = 32;

/** Leaves of an unknown subtree: objects are walked, anything else (lists included) is one path. Empty objects set nothing. */
function unknownPaths(value: unknown, path: string, out: string[], depth = 0): void {
  if (!isRecord(value) || depth >= MAX_UNKNOWN_DEPTH) {
    out.push(path);
    return;
  }
  for (const [key, child] of Object.entries(value)) unknownPaths(child, join(path, key), out, depth + 1);
}

function readPreset(
  contract: PresetContract,
  requested: string,
  document: JsonRecord,
  source: "v1" | "v2",
  at: string,
): PresetReading {
  const where = (path: string) => join(at, path);
  const version = document.version;
  if (typeof version !== "number" || !Number.isInteger(version)) {
    refuse("invalid_preset", where("version"), "The preset version is not an integer.");
  }
  if (version !== PRESET_VERSION) refuse("unsupported_version", where("version"), `Preset version ${version} is not supported.`);
  if (typeof document.themeId !== "string") refuse("invalid_preset", where("themeId"), "The preset names no theme.");
  if (document.themeId !== requested) {
    refuse("theme_mismatch", where("themeId"), `The preset is for ${JSON.stringify(document.themeId)}, not ${JSON.stringify(requested)}.`);
  }

  const values: Record<string, unknown> = {};
  const assets: Record<string, unknown> = {};
  const unsupported: string[] = [];
  const sections = contract.sections;
  const lookup = registryLookup(contract.groups, sections);
  const trees = new Map(ownerTrees(contract.groups, sections).map(({ owner, tree }) => [owner, tree]));
  const declared = new Map(contract.assets.map((asset) => [asset.key, asset]));

  /** A known path's value, checked strictly through the registry lookup. */
  const take = (settingPath: string, child: unknown, at: string): void => {
    const parsed = lookup.specFor(settingPath)!.presetSchema.safeParse(child);
    if (!parsed.success) refuse("invalid_preset", where(at), `${at}: ${parsed.error.issues[0]?.message ?? "not allowed"}.`);
    values[settingPath] = parsed.data;
  };

  const readTree = (tree: SettingsTree, value: unknown, path: string): void => {
    if (!isRecord(value)) refuse("invalid_preset", where(path), `${path} is not an object.`);
    for (const [key, child] of Object.entries(value as JsonRecord)) {
      const node = tree.get(key);
      const childPath = join(path, key);
      if (node === undefined) unknownPaths(child, childPath, unsupported);
      else if (node instanceof Map) readTree(node, child, childPath);
      else if (node instanceof FamilyNode) readFamily(node, child, childPath);
      else take(node.path, child, childPath);
    }
  };

  /** A family's record node: each key whole; one the family does not accept is unsupported. */
  const readFamily = (node: FamilyNode, value: unknown, path: string): void => {
    if (!isRecord(value)) refuse("invalid_preset", where(path), `${path} is not an object.`);
    for (const entry of familyEntries(node.family, value as JsonRecord)) {
      const entryPath = entry.segments.reduce(join, path);
      if ("notObject" in entry) refuse("invalid_preset", where(entryPath), `${entryPath} is not an object.`);
      const settingPath = `${node.family.prefix}${entry.key}`;
      if (lookup.specFor(settingPath) === undefined) unknownPaths(entry.value, entryPath, unsupported);
      else take(settingPath, entry.value, entryPath);
    }
  };

  for (const [key, value] of Object.entries(document)) {
    if (key === "version" || key === "themeId") continue;
    if (key === "settings") {
      if (!isRecord(value)) refuse("invalid_preset", where("settings"), "settings is not an object.");
      for (const [owner, leaves] of Object.entries(value as JsonRecord)) {
        const tree = trees.get(owner);
        if (tree === undefined) unknownPaths(leaves, `settings.${owner}`, unsupported);
        else readTree(tree, leaves, `settings.${owner}`);
      }
      continue;
    }
    const asset = declared.get(key);
    if (asset === undefined) {
      unknownPaths(value, key, unsupported);
      continue;
    }
    assets[key] = readAsset(asset, value, unsupported, where);
  }

  const preset: Preset = {
    ...presetFromValues(contract.groups, requested, values, sections),
    ...Object.fromEntries(contract.assets.filter((asset) => Object.hasOwn(assets, asset.key)).map((asset) => [asset.key, assets[asset.key]])),
  };
  return {
    status: "ok",
    themeId: requested,
    source,
    preset,
    values,
    assets,
    unsupported: unsupported.sort().map((path) => ({ path })),
    document,
  };
}

/** An asset's value with keys outside its objectKeys reported and dropped, then checked strictly. */
function readAsset(asset: PresetAsset, value: unknown, unsupported: string[], where: (path: string) => string): unknown {
  let candidate = value;
  if (isRecord(value)) {
    const known = Object.entries(value).filter(([key]) => asset.objectKeys.includes(key));
    for (const [key, child] of Object.entries(value)) {
      if (!asset.objectKeys.includes(key)) unknownPaths(child, `${asset.key}.${key}`, unsupported);
    }
    candidate = Object.fromEntries(known);
  }
  const parsed = asset.schema.safeParse(candidate);
  if (!parsed.success) {
    // Zod reports a union failure inside the one branch whose shape matched,
    // and at the value itself when none or several did.
    const issue = parsed.error.issues[0];
    const path = issue === undefined || issue.path.length === 0 ? asset.key : `${asset.key}.${issue.path.join(".")}`;
    refuse("invalid_preset", where(path), `${path}: ${issue?.message ?? "not allowed"}.`);
  }
  return parsed.data;
}
