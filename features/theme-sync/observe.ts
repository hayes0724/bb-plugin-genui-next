// One observation of the palette selection (design §2.2): BB's effective
// theme, the theme catalog and, when a plugin supplier is involved, the plugin
// list. Classifies the selection and names its target. Server only by use.

/** The plugin list fields the engine reads. */
export interface PluginRow {
  id: string;
  enabled: boolean;
  status: string;
  version: string;
  updatedAt?: string;
  rootDir: string;
}

export interface ThemeCatalog {
  custom: readonly string[];
  plugins: ReadonlyArray<{ id: string; pluginId: string }>;
}

/** The host reads an observation makes; each takes the abort signal. */
export interface ObservationHost {
  themeGet(signal: AbortSignal): Promise<{ themeId: string }>;
  themeCatalog(signal: AbortSignal): Promise<ThemeCatalog>;
  pluginsList(signal: AbortSignal): Promise<{ plugins: readonly PluginRow[] }>;
}

export interface SupplierState {
  pluginId: string;
  /** Present in plugins.list. */
  listed: boolean;
  enabled: boolean;
  status: string;
  version: string;
  rootDir: string;
  fingerprint: string;
}

export interface Observation {
  ticket: number;
  themeId: string;
  kind: "builtin" | "file" | "plugin";
  /** For a plugin palette: its supplier and the palette's local id. */
  supplier?: SupplierState & { localId: string };
  /** The supplier the head's activation names, from the same plugin list (the hold, §2.4). */
  activeSupplier?: SupplierState;
}

export interface Target {
  /** `<pluginId>:<themeId>`, or `plain:<themeId>`. */
  identity: string;
  themeId: string;
  plain: boolean;
  pluginId?: string;
  localId?: string;
  /** The supplier's fingerprint; null for a plain target. */
  fingerprint: string | null;
}

/** The one supplier fingerprint (T1): it changes on an update, a reinstall or an in-place rebuild. */
export function fingerprintOf(row: { version: string; updatedAt?: string }): string {
  return `${row.version}|${row.updatedAt ?? ""}`;
}

/** Listed, enabled and running: the only state a supplier is fetched in. */
export const isRunning = (supplier: SupplierState | undefined): boolean =>
  supplier !== undefined && supplier.listed && supplier.enabled && supplier.status === "running";

export function supplierState(list: { plugins: readonly PluginRow[] } | null, pluginId: string): SupplierState {
  const row = list?.plugins.find((plugin) => plugin.id === pluginId);
  if (row === undefined) return { pluginId, listed: false, enabled: false, status: "missing", version: "", rootDir: "", fingerprint: "" };
  return {
    pluginId,
    listed: true,
    enabled: row.enabled,
    status: row.status,
    version: row.version,
    rootDir: row.rootDir,
    fingerprint: fingerprintOf(row),
  };
}

const PLUGIN_PREFIX = "plugin:";

/** The palette's plugin and local id: from the catalog, or parsed from `plugin:<pluginId>:<localId>`. */
function pluginOf(themeId: string, catalog: ThemeCatalog): { pluginId: string; localId: string } | null {
  const entry = catalog.plugins.find((plugin) => plugin.id === themeId);
  const pluginId = entry?.pluginId ?? (themeId.startsWith(PLUGIN_PREFIX) ? themeId.slice(PLUGIN_PREFIX.length).split(":")[0] : undefined);
  if (pluginId === undefined || pluginId === "") return null;
  const prefix = `${PLUGIN_PREFIX}${pluginId}:`;
  if (!themeId.startsWith(prefix)) return null;
  return { pluginId, localId: themeId.slice(prefix.length) };
}

/** Classifies an observation's reads (§2.2 step 3). `list` is null when it was not read. */
export function classify(
  theme: { themeId: string },
  catalog: ThemeCatalog,
  list: { plugins: readonly PluginRow[] } | null,
  ticket: number,
  activePluginId: string | null = null,
): Observation {
  const { themeId } = theme;
  const observation: Observation = { ticket, themeId, kind: "builtin" };
  if (activePluginId !== null) observation.activeSupplier = supplierState(list, activePluginId);
  if (catalog.custom.includes(themeId)) return { ...observation, kind: "file" };
  const plugin = pluginOf(themeId, catalog);
  if (plugin === null) return observation;
  return { ...observation, kind: "plugin", supplier: { ...supplierState(list, plugin.pluginId), localId: plugin.localId } };
}

export function targetOf(observation: Observation): Target {
  const { themeId, supplier } = observation;
  if (observation.kind !== "plugin" || supplier === undefined) {
    return { identity: `plain:${themeId}`, themeId, plain: true, fingerprint: null };
  }
  return {
    identity: `${supplier.pluginId}:${themeId}`,
    themeId,
    plain: false,
    pluginId: supplier.pluginId,
    localId: supplier.localId,
    fingerprint: supplier.fingerprint,
  };
}

/** Runs `read` with the signal and a time limit; rejects on either. */
async function bounded<T>(read: (signal: AbortSignal) => Promise<T>, signal: AbortSignal, timeoutMs: number, timers: Timers): Promise<T> {
  const controller = new AbortController();
  const stop = () => controller.abort(signal.reason);
  signal.addEventListener("abort", stop, { once: true });
  const timer = timers.setTimeout(() => controller.abort(new Error("The read timed out.")), timeoutMs);
  try {
    return await Promise.race([
      read(controller.signal),
      new Promise<never>((_, reject) => {
        if (controller.signal.aborted) reject(controller.signal.reason);
        controller.signal.addEventListener("abort", () => reject(controller.signal.reason), { once: true });
      }),
    ]);
  } finally {
    timers.clearTimeout(timer);
    signal.removeEventListener("abort", stop);
  }
}

export interface Timers {
  setTimeout(callback: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
}

/**
 * One observation. The plugin list is read when the palette or the head's
 * activation names a plugin supplier. Any read that fails or times out makes
 * this a skipped tick: null, and nothing is decided (N4).
 */
export async function observe(
  host: ObservationHost,
  options: { ticket: number; activePluginId: string | null; signal: AbortSignal; timeoutMs: number; timers: Timers },
): Promise<Observation | null> {
  const read = <T>(fn: (signal: AbortSignal) => Promise<T>) => bounded(fn, options.signal, options.timeoutMs, options.timers);
  try {
    const [theme, catalog] = await Promise.all([read((s) => host.themeGet(s)), read((s) => host.themeCatalog(s))]);
    const needsList = options.activePluginId !== null || pluginOf(theme.themeId, catalog) !== null;
    const list = needsList ? await read((s) => host.pluginsList(s)) : null;
    return classify(theme, catalog, list, options.ticket, options.activePluginId);
  } catch {
    return null;
  }
}
