// `theme preview ID` (spec, command table): what choosing a BB palette would
// do to the appearance, without choosing it. It reads as a run does (the
// catalog, the plugin list and the supplier's preset.get through the same
// reader) and resolves the result against the head's layers with the store's
// own resolver (resolveWith), so the values are the ones a publish would show.
// It writes nothing: no palette selection, no staging, no revision. Assets a
// preset names are reported as requested; they are imported only when the
// palette is chosen. Server only by use.
import type { AppearanceStore, AppearanceView, Layer, Source } from "../appearance/store";
import { readPresetCall } from "../contract/envelope";
import { LIBRARY_PATH } from "../fonts/model";
import { presetContract } from "../settings";
import { classify, isRunning, targetOf, type ObservationHost } from "./observe";
import type { RunHost } from "./run";

/** The path each preset asset declaration fills when it is cleared (an explicit null). */
const ASSET_PATHS: Readonly<Record<string, string>> = { clip: "background.media", fonts: LIBRARY_PATH };

export type PreviewOutcome = "preset" | "plain" | "unavailable" | "waiting_supplier";

export interface ThemePreview {
  /** The BB palette asked about, as given. */
  themeId: string;
  identity: string;
  kind: "builtin" | "file" | "plugin";
  /** preset: it would apply a preset; plain: no preset, the current look is kept as your own settings; unavailable or waiting_supplier: it would fail for now. */
  outcome: PreviewOutcome;
  reason?: string;
  path?: string;
  message: string;
  supplier: { pluginId: string; version: string; status: string } | null;
  /** Whether choosing it retires your edits to the current theme. */
  retiresEdits: boolean;
  /** Asset declarations the preset makes, by key, as requested: imported only on choosing. */
  assets: Record<string, unknown>;
  unsupported: string[];
  /** Each setting whose value or source would change: now and after. */
  changes: Array<{ path: string; now: { value: unknown; source: Source | undefined }; after: { value: unknown; source: Source | undefined } }>;
  /** The head the preview was resolved against. */
  revision: number;
  epoch: string;
}

const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

function changesOf(view: AppearanceView, after: Pick<AppearanceView, "values" | "sources">): ThemePreview["changes"] {
  const paths = [...new Set([...Object.keys(view.sources), ...Object.keys(after.sources)])].sort();
  return paths
    .filter((path) => !same(view.values[path], after.values[path]) || view.sources[path] !== after.sources[path])
    .map((path) => ({
      path,
      now: { value: view.values[path], source: view.sources[path] },
      after: { value: after.values[path], source: after.sources[path] },
    }));
}

export async function previewTheme(
  deps: { host: ObservationHost & Pick<RunHost, "callPreset">; store: AppearanceStore; readTimeoutMs?: number },
  themeId: string,
): Promise<ThemePreview> {
  const timeout = () => AbortSignal.timeout(deps.readTimeoutMs ?? 10_000);
  const catalog = await deps.host.themeCatalog(timeout());
  const list = await deps.host.pluginsList(timeout());
  const observation = classify({ themeId }, catalog, list, 0);
  const target = targetOf(observation);
  const view = deps.store.read();
  const supplier =
    observation.supplier === undefined
      ? null
      : { pluginId: observation.supplier.pluginId, version: observation.supplier.version, status: observation.supplier.status };
  const base = {
    themeId,
    identity: target.identity,
    kind: observation.kind,
    supplier,
    assets: {},
    unsupported: [],
    revision: view.revision,
    epoch: view.epoch,
  };
  // A plain palette folds the look as it resolves now into your own settings: nothing you see changes.
  const plain = (message: string): ThemePreview => ({ ...base, outcome: "plain", message, retiresEdits: view.activation !== null && Object.keys(view.layers.edits).length > 0, changes: [] });
  if (target.plain) return plain("A palette without a preset: the current look is kept as your own settings.");
  if (!isRunning(observation.supplier)) {
    return {
      ...base,
      outcome: "waiting_supplier",
      reason: "supplier_not_running",
      message: `The theme's plugin ${target.pluginId} is ${observation.supplier?.status ?? "missing"}; it is applied once the plugin runs.`,
      retiresEdits: false,
      changes: [],
    };
  }
  const reading = await readPresetCall(presetContract, target.localId!, () =>
    deps.host.callPreset({ pluginId: target.pluginId!, localId: target.localId!, signal: timeout() }),
  );
  if (reading.status === "none") return plain("The theme declares no preset for this palette: the current look is kept as your own settings.");
  if (reading.status === "unavailable") {
    return {
      ...base,
      outcome: "unavailable",
      reason: reading.reason,
      ...(reading.path === undefined ? {} : { path: reading.path }),
      message: `${reading.message} Choosing it would show BB's colours and your own settings until the theme answers.`,
      retiresEdits: view.activation?.identity !== target.identity && Object.keys(view.layers.edits).length > 0,
      changes: [],
    };
  }
  // The same theme keeps your edits; another one retires them (spec, Different preset).
  const sameTheme = view.activation?.identity === target.identity;
  const preset: Layer = { ...reading.values };
  for (const [key, value] of Object.entries(reading.assets)) {
    if (value === null && ASSET_PATHS[key] !== undefined) preset[ASSET_PATHS[key]!] = null;
  }
  const after = deps.store.resolveWith({ base: view.layers.base, preset, edits: sameTheme ? view.layers.edits : {} }, true);
  return {
    ...base,
    outcome: "preset",
    message: sameTheme ? "This is the current theme: your edits stay." : "Choosing it applies its preset; your edits to the current theme are retired.",
    retiresEdits: !sameTheme && Object.keys(view.layers.edits).length > 0,
    assets: Object.fromEntries(Object.entries(reading.assets).filter(([, value]) => value !== null)),
    unsupported: reading.unsupported.map((entry) => entry.path),
    changes: changesOf(view, after),
  };
}

export function describePreview(preview: ThemePreview): string {
  const lines = [`Preview of ${preview.themeId} (${preview.identity}): ${preview.outcome}. ${preview.message}`];
  if (preview.reason !== undefined) lines.push(`Reason: ${preview.reason}${preview.path === undefined ? "" : ` at ${preview.path}`}`);
  for (const change of preview.changes) {
    lines.push(`  ${change.path}: ${JSON.stringify(change.now.value ?? null)} (${change.now.source ?? "unset"}) -> ${JSON.stringify(change.after.value ?? null)} (${change.after.source ?? "unset"})`);
  }
  if (preview.outcome === "preset" && preview.changes.length === 0) lines.push("  No setting would change.");
  for (const key of Object.keys(preview.assets)) lines.push(`  Asset ${key}: requested; imported when the palette is chosen.`);
  if (preview.unsupported.length > 0) lines.push(`  Not supported here: ${preview.unsupported.join(", ")}`);
  lines.push(`Nothing was changed. Resolved at revision ${preview.revision}; choose the palette with \`bb theme set ${preview.themeId}\`.`);
  return lines.join("\n");
}
