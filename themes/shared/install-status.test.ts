// What a theme's settings section shows: one pure
// mapping, deriveInstall, checked over every combination of receipt class,
// selection and engine state. The expected views come from three
// rule tables, written out below as data.
import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";
import { afterEach, describe, expect, it } from "vitest";
import { DEADLINE_MS, RECEIPT_KEY, type Receipt } from "./install-hook";
import {
  deriveInstall,
  ENGINE_PLUGIN_ID,
  engineState,
  PENDING_GRACE_MS,
  receiptClass,
  registerInstallStatus,
  type EngineView,
  type HistoryKey,
  type InstallStatus,
} from "./install-status";

const PKG = "theme-x";
const NOW = Date.parse("2026-12-06T12:00:00.000Z");
const PALETTES = ["dawn", "dusk"];
const full = (id: string) => `plugin:${PKG}:${id}`;

function receipt(patch: Partial<Receipt>): Receipt {
  return {
    schema: 1,
    attemptId: "a1",
    packageId: PKG,
    attemptedVersion: "1.0.0",
    attemptedAt: new Date(NOW - 60_000).toISOString(),
    target: full("dawn"),
    initialThemeId: "default",
    eventsLive: true,
    connectMs: 12,
    outcome: "selected",
    ...patch,
  };
}

const BOUNDARY = DEADLINE_MS + PENDING_GRACE_MS;
/** One receipt per class, the age-split ones on both sides of the boundary. */
const CLASSES: Array<{ name: string; cls: string; value: Receipt | null }> = [
  { name: "none", cls: "none", value: null },
  { name: "attempted at the boundary", cls: "pending", value: receipt({ outcome: "attempted", attemptedAt: new Date(NOW - BOUNDARY).toISOString() }) },
  { name: "attempted just now", cls: "pending", value: receipt({ outcome: "attempted", attemptedAt: new Date(NOW).toISOString() }) },
  { name: "attempted 1 ms past the boundary", cls: "interrupted", value: receipt({ outcome: "attempted", attemptedAt: new Date(NOW - BOUNDARY - 1).toISOString() }) },
  { name: "attempted long ago", cls: "interrupted", value: receipt({ outcome: "attempted" }) },
  { name: "selected", cls: "selected", value: receipt({ outcome: "selected" }) },
  { name: "already-selected", cls: "selected", value: receipt({ outcome: "already-selected" }) },
  ...(["selection-changed", "config-changed", "deadline", "unloaded", "superseded-attempt"] as const).map((reason) => ({
    name: `abandoned ${reason}`,
    cls: `abandoned:${reason}`,
    value: receipt({ outcome: "abandoned", reason }),
  })),
  ...(["setter-error", "read-error", "undeclared-palette"] as const).map((reason) => ({
    name: `failed ${reason}`,
    cls: `failed:${reason}`,
    value: receipt({ outcome: "failed", reason, message: "HTTP 400" }),
  })),
];

const SELECTIONS = { target: full("dawn"), own: full("dusk"), foreign: "nord" } as const;
const ENGINES: Record<EngineView["state"], EngineView> = {
  absent: { state: "absent" },
  disabled: { state: "disabled", version: "0.1.0" },
  "not-running": { state: "not-running", status: "error", version: "0.1.0" },
  running: { state: "running", status: "running", version: "0.1.0" },
};

// Rule 2: the history line, by receipt class, for target / own / foreign.
const HISTORY: Record<string, [HistoryKey | null, HistoryKey | null, HistoryKey | null]> = {
  "none+first": [null, null, "not-selected-on-install"],
  "none-first": [null, null, "never-selects"],
  pending: [null, null, "installing"],
  interrupted: [null, null, "interrupted"],
  selected: ["selected-on-install", null, "replaced"],
  "abandoned:selection-changed": [null, null, "kept-your-choice"],
  "abandoned:config-changed": [null, null, "kept-your-choice"],
  "abandoned:deadline": [null, null, "too-slow"],
  "abandoned:unloaded": [null, null, "unloaded"],
  "abandoned:superseded-attempt": [null, null, "other-install"],
  "failed:setter-error": [null, null, "select-failed"],
  "failed:read-error": [null, null, "read-failed"],
  "failed:undeclared-palette": [null, null, "bad-manifest"],
};
// Rule 3: the engine line, in use / not in use, and its action.
const ENGINE_LINES: Record<EngineView["state"], [string, string, "get-engine" | "open-plugins" | null]> = {
  absent: ["colours-only", "colours-only-if-selected", "get-engine"],
  disabled: ["engine-off", "engine-off-if-selected", "open-plugins"],
  "not-running": ["engine-down", "engine-down-if-selected", "open-plugins"],
  running: ["engine-applies", "engine-will-apply", null],
};

interface Row {
  label: string;
  cls: string;
  value: Receipt | null;
  selection: keyof typeof SELECTIONS;
  engine: EngineView["state"];
  firstInstall: string | null;
}
const rows: Row[] = [];
for (const firstInstall of ["dawn", null]) {
  for (const entry of CLASSES) {
    // Without a firstInstall, only "no receipt" is new; receipts behave as with one.
    if (firstInstall === null && entry.cls !== "none") continue;
    for (const selection of Object.keys(SELECTIONS) as Array<keyof typeof SELECTIONS>) {
      // With neither a receipt nor a firstInstall there is no target palette.
      if (firstInstall === null && selection === "target") continue;
      for (const engine of Object.keys(ENGINES) as Array<EngineView["state"]>) {
        rows.push({ label: `${entry.name} / ${selection} / ${engine} / firstInstall ${firstInstall}`, cls: entry.cls, value: entry.value, selection, engine, firstInstall });
      }
    }
  }
}

describe("deriveInstall over every combination", () => {
  it("covers 12 receipt classes × 3 selections × 4 engines, plus no firstInstall × 2 × 4", () => {
    const withFirst = rows.filter((row) => row.firstInstall !== null);
    expect(new Set(withFirst.map((row) => row.cls)).size).toBe(12);
    expect(new Set(withFirst.map((row) => `${row.cls}|${row.selection}|${row.engine}`)).size).toBe(144);
    expect(rows.filter((row) => row.firstInstall === null)).toHaveLength(8);
  });

  it.each(rows.map((row) => [row.label, row] as const))("%s", (_, row) => {
    expect(receiptClass(row.value, NOW)).toBe(row.cls);
    const view = deriveInstall({
      receipt: row.value,
      themeId: SELECTIONS[row.selection],
      pluginId: PKG,
      palettes: PALETTES,
      firstInstall: row.firstInstall,
      engine: ENGINES[row.engine],
      now: NOW,
    });
    const inUse = row.selection !== "foreign";
    const pending = row.cls === "pending" && !inUse;
    expect(view.state).toBe(inUse ? "in-use" : pending ? "pending" : "not-in-use");
    expect(view.action !== null).toBe(view.state === "not-in-use");
    if (view.action !== null) expect(view.action).toEqual({ kind: "use-in-appearance", palette: "dawn" });
    const historyRow = row.cls === "none" ? (row.firstInstall === null ? "none-first" : "none+first") : row.cls;
    const column = row.selection === "target" ? 0 : row.selection === "own" ? 1 : 2;
    expect(view.history).toBe(HISTORY[historyRow]![column]);
    const [inUseKey, notInUseKey, engineAction] = ENGINE_LINES[row.engine];
    expect(view.engine).toEqual({ key: inUse ? inUseKey : notInUseKey, action: engineAction });
    expect(view.engine.key === "engine-applies").toBe(row.engine === "running" && inUse);
    expect(view.refetchAt).toBe(pending ? Date.parse(row.value!.attemptedAt) + BOUNDARY : null);
  });

  it("reads the install palette from the receipt, not the manifest, once there is one (row 13: an update changed firstInstall)", () => {
    const value = receipt({ outcome: "selected", target: full("dawn") });
    const base = { receipt: value, pluginId: PKG, palettes: PALETTES, firstInstall: "dusk", engine: ENGINES.running, now: NOW };
    expect(deriveInstall({ ...base, themeId: full("dawn") })).toMatchObject({ state: "in-use", history: "selected-on-install" });
    expect(deriveInstall({ ...base, themeId: full("dusk") })).toMatchObject({ state: "in-use", history: null });
    expect(deriveInstall({ ...base, themeId: "nord" })).toMatchObject({ state: "not-in-use", history: "replaced", action: { palette: "dawn" } });
  });

  it("offers the first declared palette when neither receipt nor manifest names one that exists", () => {
    const view = deriveInstall({ receipt: null, themeId: "nord", pluginId: PKG, palettes: PALETTES, firstInstall: null, engine: ENGINES.absent, now: NOW });
    expect(view.action).toEqual({ kind: "use-in-appearance", palette: "dawn" });
    const gone = deriveInstall({ receipt: receipt({ target: full("noon"), outcome: "failed", reason: "undeclared-palette" }), themeId: "nord", pluginId: PKG, palettes: PALETTES, firstInstall: "dusk", engine: ENGINES.absent, now: NOW });
    expect(gone.action).toEqual({ kind: "use-in-appearance", palette: "dusk" });
  });

  it("treats a receipt it can't read (an older or foreign shape) as interrupted, never as selected", () => {
    for (const value of [{ outcome: "weird" }, { outcome: "attempted" }, "text", 3, { outcome: "abandoned", reason: "new-reason" }]) {
      expect(receiptClass(value, NOW)).toBe("interrupted");
    }
  });
});

describe("engineState", () => {
  it("classifies the engine's plugins.list row", () => {
    expect(engineState(undefined)).toEqual({ state: "absent" });
    expect(engineState({ id: ENGINE_PLUGIN_ID, enabled: false, status: "disabled", version: "0.1.0" })).toEqual({ state: "disabled", status: "disabled", version: "0.1.0" });
    for (const status of ["starting", "error", "degraded", "missing"]) {
      expect(engineState({ id: ENGINE_PLUGIN_ID, enabled: true, status, version: "0.1.0" }).state).toBe("not-running");
    }
    expect(engineState({ id: ENGINE_PLUGIN_ID, enabled: true, status: "running", version: "0.1.0" }).state).toBe("running");
  });
});

describe("install.status", () => {
  const hosts: Array<ReturnType<typeof createFakePluginHost>> = [];
  afterEach(async () => {
    await Promise.all(hosts.splice(0).map((host) => host.harness.lifecycle.dispose()));
  });
  const manifest = { name: `bb-plugin-${PKG}`, version: "1.0.0", bb: { themes: [{ id: "dawn", name: "Dawn" }, { id: "dusk", name: "Dusk" }] }, genuiNext: { firstInstall: "dawn" } };

  function load(themeId: string, plugins: unknown[]) {
    const host = createFakePluginHost({
      pluginId: PKG,
      sdk: {
        theme: { get: async () => ({ themeId, faviconColor: "default", customCss: null, resolvedCodeTheme: { dark: "x", light: "y", files: {} } }) },
        plugins: { list: async () => ({ plugins }) },
      } as never,
    });
    hosts.push(host);
    registerInstallStatus(host.bb, { manifest });
    return host;
  }

  it("is discoverable and read-only, and derives its view from the receipt and the live reads", async () => {
    const host = load(full("dawn"), [{ id: ENGINE_PLUGIN_ID, enabled: true, status: "running", version: "0.1.0" }]);
    await host.bb.storage.kv.set(RECEIPT_KEY, receipt({ outcome: "selected" }));
    expect(host.harness.registrations.experimental_publishedRpcMethods.map((entry) => entry.method)).toEqual(["install.status"]);
    const status = (await host.harness.behavior.callRpc("install.status", {})) as InstallStatus;
    expect(status).toMatchObject({
      firstInstall: { palette: "dawn", target: full("dawn") },
      receipt: { outcome: "selected" },
      selection: { themeId: full("dawn"), kind: "target" },
      engine: { state: "running" },
      palettes: [{ id: "dawn", name: "Dawn" }, { id: "dusk", name: "Dusk" }],
      view: { state: "in-use", history: "selected-on-install", action: null, engine: { key: "engine-applies", action: null } },
    });
    expect(await host.bb.storage.kv.get(RECEIPT_KEY)).toMatchObject({ outcome: "selected" });
  });

  it("with no engine and another palette selected: not in use, colours-only disclosure", async () => {
    const host = load("nord", [{ id: "some-other-plugin", enabled: true, status: "running", version: "1.0.0" }]);
    const status = (await host.harness.behavior.callRpc("install.status", {})) as InstallStatus;
    expect(status.receipt).toBeNull();
    expect(status.view).toMatchObject({ state: "not-in-use", history: "not-selected-on-install", action: { palette: "dawn" }, engine: { key: "colours-only-if-selected", action: "get-engine" } });
  });
});
