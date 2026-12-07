// What a theme says about its first install and about the engine: a
// read-only, discoverable `install.status` RPC, computed on every call from the
// stored receipt and two live reads (the selection and the plugin list).
//
// deriveInstall is the one mapping from those facts to what is shown. The
// live selection decides whether the theme is in use; the receipt only
// explains how that came about; the engine line is about one palette (the
// selected one, or the one offered) and says only what its preset supplies:
// a palette without a usable preset supplies colours only, whatever the
// engine's state. Nothing it derives is stored, so it can't go stale. It
// returns keys; the app holds the words.
import { defineRpcContract, type BbPluginApi } from "@get-bb/plugin-sdk";
import { z } from "zod";
import { DEADLINE_MS, firstInstallPalette, RECEIPT_KEY } from "./install-hook";
import { answerPresetGet, manifestThemeIds, withoutDefaults, type PresetServerOptions } from "./preset-server";

/** The engine's plugin id. */
export const ENGINE_PLUGIN_ID = "genui-next";
/** An attempt younger than DEADLINE_MS + this may still be running. */
export const PENDING_GRACE_MS = 5_000;

// ---- Facts ---------------------------------------------------------------------------------

export type EngineView = { state: "absent" | "disabled" | "not-running" | "running"; status?: string; version?: string };

/** The engine's row in plugins.list, classified. starting, error, degraded and missing are not running. */
export function engineState(row: { id?: string; enabled?: boolean; status?: string; version?: string } | undefined): EngineView {
  if (row === undefined) return { state: "absent" };
  const detail = { ...(row.status === undefined ? {} : { status: row.status }), ...(row.version === undefined ? {} : { version: row.version }) };
  if (row.enabled === false) return { state: "disabled", ...detail };
  return { state: row.status === "running" ? "running" : "not-running", ...detail };
}

const ABANDON_REASONS = ["selection-changed", "config-changed", "deadline", "unloaded", "superseded-attempt"] as const;
const FAIL_REASONS = ["setter-error", "read-error", "undeclared-palette"] as const;
export type ReceiptClass =
  | "none"
  | "pending"
  | "interrupted"
  | "selected"
  | `abandoned:${(typeof ABANDON_REASONS)[number]}`
  | `failed:${(typeof FAIL_REASONS)[number]}`;

/**
 * The receipt's class. An attempt with no outcome is pending while the hook
 * may still run, then interrupted. A shape this template doesn't know (an
 * older or foreign receipt) is interrupted: never shown as a selection.
 */
export function receiptClass(receipt: unknown, now: number): ReceiptClass {
  if (receipt === undefined || receipt === null) return "none";
  const value = receipt as { outcome?: unknown; reason?: unknown; attemptedAt?: unknown };
  switch (value.outcome) {
    case "attempted": {
      const at = typeof value.attemptedAt === "string" ? Date.parse(value.attemptedAt) : Number.NaN;
      return Number.isFinite(at) && now - at <= DEADLINE_MS + PENDING_GRACE_MS ? "pending" : "interrupted";
    }
    case "selected":
    case "already-selected":
      return "selected";
    case "abandoned":
      return (ABANDON_REASONS as readonly unknown[]).includes(value.reason) ? (`abandoned:${value.reason}` as ReceiptClass) : "interrupted";
    case "failed":
      return (FAIL_REASONS as readonly unknown[]).includes(value.reason) ? (`failed:${value.reason}` as ReceiptClass) : "interrupted";
    default:
      return "interrupted";
  }
}

// ---- The view ------------------------------------------------------------------------------

export const HISTORY_KEYS = [
  "not-selected-on-install",
  "never-selects",
  "installing",
  "interrupted",
  "selected-on-install",
  "replaced",
  "kept-your-choice",
  "too-slow",
  "unloaded",
  "other-install",
  "select-failed",
  "read-failed",
  "bad-manifest",
] as const;
export type HistoryKey = (typeof HISTORY_KEYS)[number];
export const ENGINE_KEYS = ["colours-only", "needs-engine", "engine-off", "engine-down", "engine-check", "engine-ready"] as const;
export type EngineKey = (typeof ENGINE_KEYS)[number];

/** What a preset supplies, as far as this template's contract can tell. */
export const PRESET_FEATURES = ["background", "chat", "fonts", "genui"] as const;
export type PresetFeature = (typeof PRESET_FEATURES)[number];
/** The preset key (top level or under settings) each feature comes from: a clip is background, `fonts` either place is fonts. */
const FEATURE_OF: Record<string, PresetFeature> = { clip: "background", background: "background", chat: "chat", fonts: "fonts", genui: "genui" };

/**
 * The features a valid preset sets, in contract order. Empty when it sets
 * something this template doesn't know (a newer contract): the words then say
 * "preset" instead of guessing.
 */
export function presetFeatures(preset: unknown): PresetFeature[] {
  const value = (preset ?? {}) as { settings?: Record<string, unknown> } & Record<string, unknown>;
  const keys = [...Object.keys(value).filter((key) => key !== "version" && key !== "themeId" && key !== "settings"), ...Object.keys(value.settings ?? {})];
  if (keys.some((key) => !Object.hasOwn(FEATURE_OF, key))) return [];
  return PRESET_FEATURES.filter((feature) => keys.some((key) => FEATURE_OF[key] === feature));
}

/** Each palette whose preset.get answers ok, with what its preset supplies. */
export function usablePresets(options: PresetServerOptions): Record<string, PresetFeature[]> {
  const schema = z.fromJSONSchema(withoutDefaults(options.contract.preset) as never);
  const ids = manifestThemeIds(options.manifest);
  const installed = Object.fromEntries(ids.map((id) => [id, Object.hasOwn(options.presets, id) ? options.presets[id] : null]));
  const out: Record<string, PresetFeature[]> = {};
  for (const id of ids) {
    const answer = answerPresetGet(schema, installed, id) as { status: string; preset?: unknown };
    if (answer.status === "ok") out[id] = presetFeatures(answer.preset);
  }
  return out;
}

export interface InstallView {
  state: "in-use" | "pending" | "not-in-use";
  history: HistoryKey | null;
  action: { kind: "use-in-appearance"; palette: string } | null;
  /** About one palette: the selected one when in use, else the one offered. */
  engine: { key: EngineKey; action: "get-engine" | "open-plugins" | null; palette: string | null; features: PresetFeature[] };
  /** Pending only: when the hook's attempt is surely over. */
  refetchAt: number | null;
}

export type SelectionKind = "target" | "own" | "foreign";

export interface InstallFacts {
  receipt: unknown;
  /** theme.get().themeId */
  themeId: string;
  pluginId: string;
  /** The local palette ids the manifest declares, in order. */
  palettes: readonly string[];
  /** The manifest's genuiNext.firstInstall. */
  firstInstall: string | null;
  /** Palettes with a usable preset, and what each supplies (usablePresets). */
  presets: Readonly<Record<string, readonly PresetFeature[]>>;
  engine: EngineView;
  now: number;
}

/** The install palette's full id: the receipt's target once there is one, otherwise the manifest's. */
export function installTarget(facts: Pick<InstallFacts, "receipt" | "pluginId" | "firstInstall">): string | null {
  const target = (facts.receipt as { target?: unknown } | null | undefined)?.target;
  if (facts.receipt !== undefined && facts.receipt !== null && typeof target === "string") return target;
  return facts.firstInstall === null ? null : `plugin:${facts.pluginId}:${facts.firstInstall}`;
}

export function selectionKind(facts: Pick<InstallFacts, "receipt" | "pluginId" | "firstInstall" | "themeId">): SelectionKind {
  if (facts.themeId === installTarget(facts)) return "target";
  return facts.themeId.startsWith(`plugin:${facts.pluginId}:`) ? "own" : "foreign";
}

const HISTORY_WHEN_FOREIGN: Record<Exclude<ReceiptClass, "none">, HistoryKey> = {
  pending: "installing",
  interrupted: "interrupted",
  selected: "replaced",
  "abandoned:selection-changed": "kept-your-choice",
  "abandoned:config-changed": "kept-your-choice",
  "abandoned:deadline": "too-slow",
  "abandoned:unloaded": "unloaded",
  "abandoned:superseded-attempt": "other-install",
  "failed:setter-error": "select-failed",
  "failed:read-error": "read-failed",
  "failed:undeclared-palette": "bad-manifest",
};

/** For a palette with a preset: the line by engine state, in use / not in use, and its action. */
const ENGINE_LINE: Record<EngineView["state"], { inUse: EngineKey; notInUse: EngineKey; action: InstallView["engine"]["action"] }> = {
  absent: { inUse: "needs-engine", notInUse: "needs-engine", action: "get-engine" },
  disabled: { inUse: "engine-off", notInUse: "engine-off", action: "open-plugins" },
  "not-running": { inUse: "engine-down", notInUse: "engine-down", action: "open-plugins" },
  running: { inUse: "engine-check", notInUse: "engine-ready", action: null },
};

/** The one mapping from facts to what the theme shows. */
export function deriveInstall(facts: InstallFacts): InstallView {
  const cls = receiptClass(facts.receipt, facts.now);
  const kind = selectionKind(facts);
  const inUse = kind !== "foreign";
  // Rule 1: the selection decides the state.
  const state: InstallView["state"] = inUse ? "in-use" : cls === "pending" ? "pending" : "not-in-use";
  // Rule 2: the history line explains how it came about.
  let history: HistoryKey | null = null;
  if (kind === "target" && cls === "selected") history = "selected-on-install";
  else if (kind === "foreign") history = cls === "none" ? (facts.firstInstall === null ? "never-selects" : "not-selected-on-install") : HISTORY_WHEN_FOREIGN[cls];
  // The palette to choose: the install palette if the package still has it, else the manifest's, else its first.
  const declared = (id: string | null) => (id !== null && facts.palettes.includes(id) ? id : null);
  const target = installTarget(facts);
  const targetLocal = target?.startsWith(`plugin:${facts.pluginId}:`) ? target.slice(`plugin:${facts.pluginId}:`.length) : null;
  const palette = declared(targetLocal) ?? declared(facts.firstInstall) ?? facts.palettes[0] ?? null;
  const action = state === "not-in-use" && palette !== null ? ({ kind: "use-in-appearance", palette } as const) : null;
  // Rule 3: the engine line, about the selected palette or the one offered.
  const prefix = `plugin:${facts.pluginId}:`;
  const about = inUse ? (facts.themeId.startsWith(prefix) ? facts.themeId.slice(prefix.length) : null) : palette;
  const features = about !== null && Object.hasOwn(facts.presets, about) ? [...facts.presets[about]!] : null;
  const line = ENGINE_LINE[facts.engine.state];
  const engine: InstallView["engine"] =
    features === null
      ? { key: "colours-only", action: null, palette: about, features: [] }
      : { key: inUse ? line.inUse : line.notInUse, action: line.action, palette: about, features };
  const attemptedAt = Date.parse((facts.receipt as { attemptedAt?: string } | null)?.attemptedAt ?? "");
  return {
    state,
    history,
    action,
    engine,
    refetchAt: state === "pending" ? attemptedAt + DEADLINE_MS + PENDING_GRACE_MS : null,
  };
}

// ---- The RPC -------------------------------------------------------------------------------

const engineSchema = z.object({ state: z.enum(["absent", "disabled", "not-running", "running"]), status: z.string().optional(), version: z.string().optional() });
const viewSchema = z.object({
  state: z.enum(["in-use", "pending", "not-in-use"]),
  history: z.enum(HISTORY_KEYS).nullable(),
  action: z.object({ kind: z.literal("use-in-appearance"), palette: z.string() }).nullable(),
  engine: z.object({
    key: z.enum(ENGINE_KEYS),
    action: z.enum(["get-engine", "open-plugins"]).nullable(),
    palette: z.string().nullable(),
    features: z.array(z.enum(PRESET_FEATURES)),
  }),
  refetchAt: z.number().nullable(),
});
const statusSchema = z.object({
  firstInstall: z.object({ palette: z.string().nullable(), target: z.string().nullable() }),
  receipt: z.record(z.string(), z.unknown()).nullable(),
  selection: z.object({ themeId: z.string(), kind: z.enum(["target", "own", "foreign"]) }),
  engine: engineSchema,
  palettes: z.array(z.object({ id: z.string(), name: z.string() })),
  view: viewSchema,
});

export interface InstallStatus {
  firstInstall: { palette: string | null; target: string | null };
  receipt: Record<string, unknown> | null;
  selection: { themeId: string; kind: SelectionKind };
  engine: EngineView;
  palettes: Array<{ id: string; name: string }>;
  view: InstallView;
}

export const installStatusContract = defineRpcContract({
  "install.status": { input: z.strictObject({}), output: statusSchema as unknown as z.ZodType<InstallStatus> },
});

/** Each declared palette's id and manifest name (the id when it has none). */
export function manifestPalettes(manifest: unknown): Array<{ id: string; name: string }> {
  const themes = (manifest as { bb?: { themes?: Array<{ id?: unknown; name?: unknown }> } } | null)?.bb?.themes ?? [];
  const ids = new Set(manifestThemeIds(manifest));
  return themes.filter((theme) => ids.has(theme.id as string)).map((theme) => ({ id: theme.id as string, name: typeof theme.name === "string" ? theme.name : (theme.id as string) }));
}

/** Registers the read-only install.status for the package; `presets` comes from usablePresets. */
export function registerInstallStatus(bb: BbPluginApi, options: { manifest: unknown; presets: Readonly<Record<string, readonly PresetFeature[]>> }): void {
  const firstInstall = firstInstallPalette(options.manifest);
  const palettes = manifestPalettes(options.manifest);
  bb.rpc.register(
    installStatusContract,
    {
      "install.status": async () => {
        const [stored, selection, list] = await Promise.all([bb.storage.kv.get(RECEIPT_KEY), bb.sdk.theme.get(), bb.sdk.plugins.list()]);
        const receipt = typeof stored === "object" && stored !== null && !Array.isArray(stored) ? (stored as Record<string, unknown>) : stored === undefined ? null : { value: stored };
        const engine = engineState((list.plugins as Array<{ id: string; enabled?: boolean; status?: string; version?: string }>).find((row) => row.id === ENGINE_PLUGIN_ID));
        const facts: InstallFacts = { receipt: stored ?? null, themeId: selection.themeId, pluginId: bb.pluginId, palettes: palettes.map((p) => p.id), firstInstall, presets: options.presets, engine, now: Date.now() };
        return {
          firstInstall: { palette: firstInstall, target: firstInstall === null ? null : `plugin:${bb.pluginId}:${firstInstall}` },
          receipt,
          selection: { themeId: selection.themeId, kind: selectionKind(facts) },
          engine,
          palettes,
          view: deriveInstall(facts),
        };
      },
    },
    { experimental_discoverable: true, experimental_description: "This theme's first-install outcome and whether GenUI Next is running." },
  );
}
