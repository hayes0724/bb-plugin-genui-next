// Test-only: the S04 fixture theme packages as suppliers for a theme sync
// world. Each is copied next to the world's database, loaded on its own fake
// host through the shared preset server, and listed on the world's FakeBb.
// Kept apart from harness.ts, which imports no fake host.
import { cpSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";
import envelopeSchemaJson from "../../contract/preset-envelope.schema.json" with { type: "json" };
import presetSchemaJson from "../../contract/preset.schema.json" with { type: "json" };
import { manifestThemeIds, registerPresetServer } from "../../themes/shared/preset-server";
import { presetAnswerSchema } from "../contract/envelope";
import type { World } from "./harness";


const FIXTURES_DIR = join(dirname(fileURLToPath(import.meta.url)), "../../themes/fixtures");

export interface FixtureSupplier {
  pluginId: string;
  /** The package copy this supplier is served from (its rootDir). */
  dir: string;
  version: string;
  /** The catalog id of a local palette: `plugin:<pluginId>:<localId>`. */
  palette(localId: string): string;
  /** The identity the engine claims for a local palette. */
  identity(localId: string): string;
  /** Reads a preset file of the copy. */
  preset(localId: string): Record<string, unknown>;
  /** Writes a preset file of the copy; served after the next `reload` or `update`. */
  writePreset(localId: string, data: Record<string, unknown>): void;
  /** Re-reads the package (a same-version reload): a new updatedAt, the same version. */
  reload(): Promise<void>;
  /** A new version of the package: re-read, a new version and updatedAt. */
  update(version: string): Promise<void>;
  /** BB unloads it (disable, removal): calls fail as `plugin_not_running`. */
  unload(): void;
  /**
   * How preset.get answers: as served, never (until the call is aborted), or
   * `unknown_method` (a package that is not loaded yet).
   */
  mode: "serve" | "hang" | "unknown_method";
  /** Called on each preset.get before it answers (tests change the world here). */
  onCall: ((localId: string) => void) | null;
  calls: string[];
}

const fixtureHosts: Array<ReturnType<typeof createFakePluginHost>> = [];
export async function disposeFixtures(): Promise<void> {
  await Promise.all(fixtureHosts.splice(0).map((host) => host.harness.lifecycle.dispose()));
}

/**
 * Copies `themes/fixtures/theme-fixture-<name>` next to the world's database,
 * loads it on its own fake host through the shared preset server, and lists it
 * on `w.bb`: catalog entries for its palettes, a running plugin row whose
 * rootDir is the copy, and preset.get answered by that host (as BB's callRpc
 * does, the answer is parsed with presetAnswerSchema).
 */
export async function loadFixture(w: World, name: "dawn" | "dusk"): Promise<FixtureSupplier> {
  const pluginId = `theme-fixture-${name}`;
  const dir = join(dirname(w.file), pluginId);
  cpSync(join(FIXTURES_DIR, pluginId), dir, { recursive: true });
  const manifestFile = join(dir, "package.json");
  const presetFile = (localId: string) => join(dir, "presets", `${localId}.json`);
  let served: ReturnType<typeof createFakePluginHost> | null = null;
  let stamp = 0;

  async function serve(version: string): Promise<void> {
    const manifest = JSON.parse(readFileSync(manifestFile, "utf8")) as { version: string };
    manifest.version = version;
    writeFileSync(manifestFile, `${JSON.stringify(manifest, null, 2)}\n`);
    const ids = manifestThemeIds(manifest);
    const presets: Record<string, unknown> = {};
    for (const id of ids) if (existsSync(presetFile(id))) presets[id] = JSON.parse(readFileSync(presetFile(id), "utf8"));
    const host = createFakePluginHost({ pluginId });
    fixtureHosts.push(host);
    registerPresetServer(host.bb, { manifest, presets, contract: { preset: presetSchemaJson, envelope: envelopeSchemaJson } });
    served = host;
    stamp += 1;
    supplier.version = version;
    w.bb.setPlugin(pluginId, { version, rootDir: dir, updatedAt: new Date(Date.UTC(2026, 11, 1, 0, 0, stamp)).toISOString() });
    for (const id of ids) {
      const entry = { id: `plugin:${pluginId}:${id}`, pluginId };
      if (!w.bb.catalog.plugins.some((row) => row.id === entry.id)) w.bb.catalog.plugins.push(entry);
    }
  }

  w.bb.suppliers.set(pluginId, async (localId, signal) => {
    supplier.calls.push(localId);
    supplier.onCall?.(localId);
    if (supplier.mode === "hang") {
      await new Promise((_, reject) => {
        if (signal.aborted) reject(signal.reason);
        signal.addEventListener("abort", () => reject(signal.reason), { once: true });
      });
    }
    if (supplier.mode === "unknown_method") throw Object.assign(new Error("unknown method preset.get"), { code: "unknown_method" });
    if (served === null) throw Object.assign(new Error(`plugin "${pluginId}" is not running`), { code: "plugin_not_running" });
    const answer = await served.harness.behavior.callRpc("preset.get", { themeId: localId });
    const parsed = presetAnswerSchema.safeParse(answer);
    if (!parsed.success) throw Object.assign(new Error("rpc response validation failed"), { code: "invalid_response" });
    return parsed.data;
  });

  const supplier: FixtureSupplier = {
    pluginId,
    dir,
    version: "",
    palette: (localId) => `plugin:${pluginId}:${localId}`,
    identity: (localId) => `${pluginId}:plugin:${pluginId}:${localId}`,
    preset: (localId) => JSON.parse(readFileSync(presetFile(localId), "utf8")) as Record<string, unknown>,
    writePreset: (localId, data) => writeFileSync(presetFile(localId), `${JSON.stringify(data, null, 2)}\n`),
    reload: () => serve(supplier.version),
    update: (version) => serve(version),
    unload() {
      served = null;
    },
    mode: "serve",
    onCall: null,
    calls: [],
  };
  await serve(JSON.parse(readFileSync(manifestFile, "utf8")).version as string);
  return supplier;
}
