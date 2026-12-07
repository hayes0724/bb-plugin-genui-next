// GenUI Next's view of the fixture theme packages: each loads on a fake host,
// advertises preset.get, and answers for every palette its manifest declares.
// The consumer is a GenUI Next fake host whose bb.sdk.plugins.callRpc reaches
// the theme packages that are loaded, as BB's does, and refuses the rest. It
// reads them as the engine does (presetAnswerSchema as the output schema, then
// readPresetCall) and checks what a preset names: the file is inside its
// package, holds media the background library accepts, and is listed with a
// licence in the package's README. It tells apart a palette without a preset,
// a malformed preset and a supplier that is not loaded.
import { readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { dirname, join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { defineRpcContract, experimental_PluginRpcCallError, type BbPluginApi } from "@get-bb/plugin-sdk";
import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";
import { afterEach, describe, expect, it } from "vitest";
import { z } from "zod";
import { sniffMedia } from "../../features/background/media";
import { MAX_MEDIA_BYTES } from "../../features/background/model";
import { checkFontFile } from "../../features/fonts/format";
import { assetIdentity, presetDigest } from "../../features/contract/digest";
import { presetAnswerSchema, readPresetCall, type PresetReading } from "../../features/contract/envelope";
import { presetAssets, presetContract } from "../../features/settings";
import { manifestThemeIds } from "../shared/preset-server";
import dawnServer from "./theme-fixture-dawn/server";
import duskServer from "./theme-fixture-dusk/server";

const here = dirname(fileURLToPath(import.meta.url));
const contract = presetContract;
/** Licences a fixture asset may carry: redistributable without conditions a test fixture cannot meet. */
const LICENCES = new Set(["CC0-1.0", "OFL-1.1", "MIT"]);
/** BB reads at most this much of a palette's CSS. */
const MAX_THEME_CSS = 256_000;

interface Fixture {
  dir: string;
  server: (bb: BbPluginApi) => void;
}
const fixtures: Record<string, Fixture> = {
  dawn: { dir: join(here, "theme-fixture-dawn"), server: dawnServer },
  dusk: { dir: join(here, "theme-fixture-dusk"), server: duskServer },
};

const manifestOf = (fixture: Fixture) =>
  JSON.parse(readFileSync(join(fixture.dir, "package.json"), "utf8")) as {
    name: string;
    version: string;
    bb: { themes: Array<{ id: string; css: string }> };
  };

/** BB's plugin id rule: the package name's last component minus `bb-plugin-`. */
const pluginIdOf = (name: string) =>
  name
    .split("/")
    .at(-1)!
    .replace(/^bb-plugin-/, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");

type Host = ReturnType<typeof createFakePluginHost>;

/** The theme packages BB has loaded, by plugin id. */
const loaded = new Map<string, Host>();
/** Each package host's plugin id; `bb` is unusable once a host is disposed. */
const supplierIds = new WeakMap<Host, string>();
const hosts: Host[] = [];
afterEach(async () => {
  loaded.clear();
  await Promise.all(hosts.splice(0).map((host) => host.harness.lifecycle.dispose()));
});

/**
 * GenUI Next on its own fake host. plugins.callRpc reaches only loaded
 * packages, with the host's RPC semantics, and fails as BB's does, with the
 * SDK's experimental_PluginRpcCallError: plugin_not_running for a package that
 * is not loaded, the supplier host's own error (unknown_method, invalid_output)
 * for a failed call, and invalid_response when the answer fails the caller's
 * output schema.
 */
function engine(): Host {
  const host = createFakePluginHost({
    pluginId: "genui-next",
    sdk: {
      plugins: {
        callRpc: async ({ pluginId, method, input, outputSchema }) => {
          const supplier = loaded.get(pluginId);
          if (supplier === undefined) {
            throw new experimental_PluginRpcCallError({ code: "plugin_not_running", message: `plugin "${pluginId}" is not running` });
          }
          const result = await supplier.harness.behavior.callRpc(method, input, {
            experimental_caller: { kind: "plugin", pluginId: "genui-next" },
          });
          const parsed = outputSchema.safeParse(result);
          if (!parsed.success) {
            throw new experimental_PluginRpcCallError({
              code: "invalid_response",
              message: "rpc response validation failed",
              issues: parsed.error.issues.map((issue) => ({ message: issue.message, path: issue.path.map((part) => (typeof part === "number" ? part : String(part))) })),
            });
          }
          return parsed.data;
        },
      },
    },
  });
  hosts.push(host);
  return host;
}

async function load(fixture: Fixture | { pluginId: string; server: (bb: BbPluginApi) => void }, sdk?: object): Promise<Host> {
  const host = createFakePluginHost({ pluginId: "pluginId" in fixture ? fixture.pluginId : pluginIdOf(manifestOf(fixture).name), ...(sdk === undefined ? {} : { sdk: sdk as never }) });
  hosts.push(host);
  await fixture.server(host.bb);
  loaded.set(host.bb.pluginId, host);
  supplierIds.set(host, host.bb.pluginId);
  return host;
}

/** Unloads a package, as BB does on disable or removal. */
async function unload(host: Host): Promise<void> {
  loaded.delete(supplierIds.get(host)!);
  await host.harness.lifecycle.dispose();
}

/** preset.get as the engine calls it: bb.sdk.plugins.callRpc with presetAnswerSchema, then read. */
function callPreset(supplier: Host, themeId: string): Promise<PresetReading> {
  const pluginId = supplierIds.get(supplier)!;
  const caller = engine();
  return readPresetCall(contract, themeId, () =>
    caller.bb.sdk.plugins.callRpc({ pluginId, method: "preset.get", input: { themeId }, outputSchema: presetAnswerSchema }),
  );
}

function expectOk(reading: PresetReading): Extract<PresetReading, { status: "ok" }> {
  if (reading.status !== "ok") throw new Error(`expected ok, got ${JSON.stringify(reading)}`);
  return reading;
}

/** A preset's `./` file inside the package, after symlinks, or an error. */
function packageFile(fixture: Fixture, location: string): string {
  const root = realpathSync(fixture.dir);
  const path = realpathSync(join(root, location));
  const inside = relative(root, path);
  if (inside.startsWith("..") || inside.startsWith(sep)) throw new Error(`${location} leaves the package`);
  return path;
}

/** The README's asset table: file → licence. */
function notices(fixture: Fixture): Map<string, string> {
  const readme = readFileSync(join(fixture.dir, "README.md"), "utf8");
  const rows = readme
    .split("\n")
    .map((line) => /^\| `(assets\/[^`]+)` \| [^|]+ \| ([^|]+?) \| ([^|]+?) \|$/.exec(line))
    .filter((match): match is RegExpExecArray => match !== null);
  return new Map(rows.map((row) => [row[1]!, row[2]!]));
}

function assetFiles(fixture: Fixture): string[] {
  const root = join(fixture.dir, "assets");
  return (readdirSync(root, { recursive: true, encoding: "utf8" }) as string[])
    .filter((name) => statSync(join(root, name)).isFile())
    .map((name) => `assets/${name.split(sep).join("/")}`)
    .sort();
}

/** Each package's palettes, in manifest order. */
const PALETTES: Readonly<Record<string, readonly string[]>> = {
  dawn: ["dawn", "dawn-plain"],
  dusk: ["dusk", "dusk-malformed", "dusk-type", "dusk-type-plain"],
};

describe.each(Object.entries(fixtures))("the %s fixture package", (name, fixture) => {
  const manifest = manifestOf(fixture);

  it("has the manifest fields BB requires of a plugin", () => {
    const bb = manifest.bb as unknown as Record<string, unknown>;
    expect(pluginIdOf(manifest.name)).toMatch(/^theme-fixture-[a-z]+$/);
    for (const field of ["name", "description", "server"]) expect(typeof bb[field], field).toBe("string");
    expect(bb.branding, "branding").toMatchObject({ icon: expect.any(String) });
    expect(readFileSync(packageFile(fixture, bb.server as string), "utf8")).toMatch(/themeServer\(/);
  });

  it("declares its palettes, each with its CSS inside the package", () => {
    const ids = manifestThemeIds(manifest);
    expect(ids).toEqual(PALETTES[name]);
    expect(ids).toEqual(manifest.bb.themes.map((theme) => theme.id));
    for (const theme of manifest.bb.themes) {
      const css = readFileSync(packageFile(fixture, theme.css), "utf8");
      expect(css.length, theme.css).toBeLessThanOrEqual(MAX_THEME_CSS);
      expect(css, theme.css).toMatch(/--canvas:/);
    }
  });

  it("loads and advertises preset.get, taking a local theme id and answering with an envelope", async () => {
    const host = await load(fixture);
    expect(host.harness.registrations.rpcMethods).toEqual(["preset.get", "install.status"]);
    const published = host.harness.registrations.experimental_publishedRpcMethods;
    expect(published.map((entry) => entry.method)).toEqual(["preset.get", "install.status"]);
    const input = z.fromJSONSchema(published[0]!.inputSchema as never);
    expect(input.safeParse({ themeId: manifest.bb.themes[0]!.id }).success).toBe(true);
    expect(input.safeParse({ themeId: `plugin:${host.bb.pluginId}:${manifest.bb.themes[0]!.id}` }).success).toBe(false);
    const output = z.fromJSONSchema(published[0]!.outputSchema as never);
    expect(output.safeParse({ envelopeVersion: 1, themeId: "x", status: "none" }).success).toBe(true);
    expect(output.safeParse({ version: 2, themeId: "x" }).success).toBe(false);
  });

  it("lists every asset file in its README with a redistributable licence, and nothing that is not there", () => {
    const listed = notices(fixture);
    expect([...listed.keys()].sort()).toEqual(assetFiles(fixture));
    for (const [file, licence] of listed) expect(LICENCES, `${file}: ${licence}`).toContain(licence);
  });

  it("answers unavailable once it is no longer loaded", async () => {
    const host = await load(fixture);
    const [first] = manifestThemeIds(manifest);
    expect((await callPreset(host, first!)).status).not.toBe("unavailable");
    await unload(host);
    expect(await callPreset(host, first!)).toMatchObject({ status: "unavailable", reason: "supplier_unreachable" });
  });
});

describe("installing a fixture from Git", () => {
  const dependenciesOf = (dir: string) =>
    (JSON.parse(readFileSync(join(dir, "package.json"), "utf8")) as { dependencies?: Record<string, string> }).dependencies;

  it("dawn declares the template's dependencies, which BB's Git install builds its server against; dusk stays path-only", () => {
    // BB checks a Git install by building its server from the package's own node_modules.
    const template = dependenciesOf(join(here, "..", "theme-default"));
    expect(Object.keys(template ?? {}).sort()).toEqual(["@get-bb/plugin-sdk", "zod"]);
    expect(dependenciesOf(fixtures.dawn.dir)).toEqual(template);
    expect(dependenciesOf(fixtures.dusk.dir)).toBeUndefined();
  });
});

describe("reading the fixture palettes", () => {
  it("reads dawn and dusk as ok, with files inside their packages that hold accepted, licensed media", async () => {
    for (const [name, fixture] of Object.entries(fixtures)) {
      const host = await load(fixture);
      const reading = expectOk(await callPreset(host, name));
      expect(reading).toMatchObject({ themeId: name, source: "v2", unsupported: [] });
      // Through the host's output validation and the caller's schema, the preset arrives as written: sparse.
      const written = JSON.parse(readFileSync(join(fixture.dir, "presets", `${name}.json`), "utf8"));
      expect(reading.document).toEqual(written);
      expect(reading.preset).toEqual(written);
      const references = presetAssets.flatMap((asset) =>
        Object.hasOwn(reading.assets, asset.key) ? asset.references(reading.assets[asset.key]) : [],
      );
      expect(references.map((reference) => reference.kind)).toEqual(["file"]);
      const identities: Record<string, string> = {};
      for (const reference of references) {
        const bytes = readFileSync(packageFile(fixture, reference.location));
        expect(bytes.length, reference.location).toBeLessThanOrEqual(MAX_MEDIA_BYTES);
        expect(sniffMedia(bytes), reference.location).not.toBeNull();
        expect(notices(fixture).get(reference.location.replace(/^\.\//, "")), reference.location).toBe("CC0-1.0");
        identities[reference.id] = assetIdentity(bytes);
      }
      const supplier = { pluginId: host.bb.pluginId, version: manifestOf(fixture).version };
      expect(presetDigest(contract, { supplier, preset: reading.preset, assets: identities })).toMatch(/^sha256:[0-9a-f]{64}$/);
    }
  });

  it("reads dusk-type as ok: fonts only, its packaged face a licensed font inside the package, and a declared system family", async () => {
    const fixture = fixtures.dusk!;
    const host = await load(fixture);
    const reading = expectOk(await callPreset(host, "dusk-type"));
    expect(reading).toMatchObject({ themeId: "dusk-type", source: "v2", unsupported: [] });
    const written = JSON.parse(readFileSync(join(fixture.dir, "presets", "dusk-type.json"), "utf8"));
    expect(reading.preset).toEqual(written);
    expect(reading.values).toMatchObject({ "fonts.sans": "GenUI Fixture Block", "fonts.mono": "GenUI Fixture Missing", "fonts.terminal": "GenUI Fixture Block" });
    const references = presetAssets.flatMap((asset) => (Object.hasOwn(reading.assets, asset.key) ? asset.references(reading.assets[asset.key]) : []));
    expect(references.map((reference) => [reference.kind, reference.location])).toEqual([["file", "./assets/fonts/fixture-block.ttf"]]);
    const bytes = readFileSync(packageFile(fixture, references[0]!.location));
    expect(checkFontFile(bytes)).toMatchObject({ ok: true, format: "ttf" });
    expect(notices(fixture).get("assets/fonts/fixture-block.ttf")).toBe("CC0-1.0");
    expect(reading.assets.fonts).toContainEqual({ family: "GenUI Fixture Missing", system: true });
  });

  it("finds opposite settings in dawn and dusk, so switching between them shows", async () => {
    const dawn = expectOk(await callPreset(await load(fixtures.dawn!), "dawn"));
    const dusk = expectOk(await callPreset(await load(fixtures.dusk!), "dusk"));
    const shared = Object.keys(dawn.values).filter((path) => Object.hasOwn(dusk.values, path) && path !== "background.enabled");
    expect(shared.length).toBeGreaterThanOrEqual(4);
    for (const path of shared) expect(dawn.values[path], path).not.toEqual(dusk.values[path]);
    expect(dawn.assets.clip).not.toEqual(dusk.assets.clip);
  });

  it("tells apart a palette from another publisher with no preset.get, which the caller treats as plain", async () => {
    const cssOnly = await load({ pluginId: "theme-css-only", server: () => {} });
    expect(await callPreset(cssOnly, "slate")).toMatchObject({ status: "unavailable", reason: "no_preset_method", callCode: "unknown_method" });
  });

  it("reads a malformed answer's fault from the answer itself, or from the supplier's output check", async () => {
    // preset.get with a loose output schema answering ok without a preset: it reaches the reader.
    const loose = await load({
      pluginId: "theme-loose",
      server: (bb) =>
        bb.rpc.register(
          defineRpcContract({ "preset.get": { input: z.object({ themeId: z.string() }), output: z.record(z.string(), z.json()) } }),
          { "preset.get": ({ themeId }) => ({ envelopeVersion: 1, themeId, status: "ok" }) },
        ),
    });
    expect(await callPreset(loose, "slate")).toMatchObject({ status: "unavailable", reason: "invalid_envelope", path: "preset" });
    // preset.get whose answer fails its own output schema: the host refuses it with invalid_output.
    const strict = await load({
      pluginId: "theme-strict",
      server: (bb) =>
        bb.rpc.register(
          defineRpcContract({ "preset.get": { input: z.object({ themeId: z.string() }), output: z.object({ envelopeVersion: z.literal(1), status: z.string() }) } }),
          { "preset.get": () => ({ envelopeVersion: 2, status: "ok" }) as never },
        ),
    });
    expect(await callPreset(strict, "slate")).toMatchObject({
      status: "unavailable",
      reason: "invalid_envelope",
      path: "envelopeVersion",
      callCode: "invalid_output",
    });
  });

  it("tells apart no preset, a malformed preset and an unloaded supplier", async () => {
    const dawn = await load(fixtures.dawn!);
    const dusk = await load(fixtures.dusk!);
    expect(await callPreset(dawn, "dawn-plain")).toEqual({ status: "none", themeId: "dawn-plain" });
    expect(await callPreset(dusk, "dusk-type-plain")).toEqual({ status: "none", themeId: "dusk-type-plain" });
    expect(await callPreset(dusk, "dusk-malformed")).toMatchObject({
      status: "unavailable",
      reason: "supplier",
      supplierReason: "invalid_preset",
      path: "settings.background.glass",
    });
    await unload(dusk);
    expect(await callPreset(dusk, "dusk")).toMatchObject({
      status: "unavailable",
      reason: "supplier_unreachable",
      callCode: "plugin_not_running",
    });
    // The other package is unaffected.
    expect((await callPreset(dawn, "dawn")).status).toBe("ok");
  });

  it("logs the malformed preset once at load and still serves its sibling", async () => {
    const dusk = await load(fixtures.dusk!);
    const warnings = dusk.harness.inspection.logEntries.filter((entry) => entry.level === "warn").map((entry) => entry.message);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toMatch(/dusk-malformed.*invalid_preset/);
    expect((await callPreset(dusk, "dusk")).status).toBe("ok");
  });

  it("answers unknown_theme for an id neither manifest declares", async () => {
    expect(await callPreset(await load(fixtures.dawn!), "dusk")).toMatchObject({
      status: "unavailable",
      reason: "supplier",
      supplierReason: "unknown_theme",
    });
  });
});

/**
 * A theme area shared by the packages loaded on it: theme.get and theme.set
 * keep one selection, subscribe serves an open socket (the SDK replays
 * "connected" to a new connection listener), and plugins.list holds the
 * engine's row when it is installed.
 */
function themeArea(engineRow: { id: string; enabled: boolean; status: string } | null) {
  const selection = { themeId: "nord", faviconColor: "teal" };
  const sets: Array<{ themeId: string }> = [];
  const answer = () => ({ ...selection, customCss: null, resolvedCodeTheme: { dark: "x", light: "y", files: {} } });
  return {
    selection,
    sets,
    sdk: {
      theme: {
        get: async () => answer(),
        set: async (input: { themeId: string; faviconColor: string }) => {
          sets.push(input);
          selection.themeId = input.themeId;
          return answer();
        },
      },
      subscribe: ({ event, callback }: { event: string; callback: (payload: unknown) => void }) => {
        if (event === "realtime:connection") queueMicrotask(() => callback({ state: "connected", reconnected: false, reconnectDelayMs: null }));
        return () => {};
      },
      plugins: { list: async () => ({ plugins: engineRow === null ? [] : [engineRow] }) },
    },
  };
}

describe("a fresh install, then the engine", () => {
  it("dawn selects itself once, and the engine's preset.get for the selection then answers ok", async () => {
    const area = themeArea({ id: "genui-next", enabled: true, status: "running" });
    const dawn = await load(fixtures.dawn!, area.sdk);
    await dawn.harness.lifecycle.install();
    expect(area.sets).toEqual([{ themeId: "plugin:theme-fixture-dawn:dawn", faviconColor: "teal" }]);
    const [, supplier, local] = area.selection.themeId.split(":");
    expect(supplier).toBe(dawn.bb.pluginId);
    const reading = expectOk(await callPreset(dawn, local!));
    expect(reading.preset.themeId).toBe("dawn");
    const status = (await dawn.harness.behavior.callRpc("install.status", {})) as { view: { state: string; history: string | null; engine: { key: string } } };
    expect(status.view).toMatchObject({ state: "in-use", history: "selected-on-install", engine: { key: "engine-check", palette: "dawn", features: ["background"] } });
  });

  it("dusk never selects itself, and its status names the palettes to choose", async () => {
    const area = themeArea({ id: "genui-next", enabled: true, status: "running" });
    const dusk = await load(fixtures.dusk!, area.sdk);
    await dusk.harness.lifecycle.install();
    expect(area.sets).toEqual([]);
    const status = (await dusk.harness.behavior.callRpc("install.status", {})) as { view: unknown };
    expect(status.view).toEqual({ state: "not-in-use", history: "never-selects", action: { kind: "use-in-appearance", palette: "dusk" }, engine: { key: "engine-ready", action: null, palette: "dusk", features: ["background"] }, refetchAt: null });
  });

  it.each([
    ["absent", null, "needs-engine", "get-engine"],
    ["turned off", { id: "genui-next", enabled: false, status: "stopped" }, "engine-off", "open-plugins"],
  ] as const)("with the engine %s, dawn still selects itself and points to the engine for its background", async (_, row, key, action) => {
    const area = themeArea(row);
    const dawn = await load(fixtures.dawn!, area.sdk);
    await dawn.harness.lifecycle.install();
    expect(area.selection.themeId).toBe("plugin:theme-fixture-dawn:dawn");
    const status = (await dawn.harness.behavior.callRpc("install.status", {})) as { view: unknown };
    expect(status.view).toMatchObject({ state: "in-use", history: "selected-on-install", engine: { key, action, palette: "dawn", features: ["background"] } });
  });

  it("counts a malformed preset as none: dusk-malformed selected supplies colours only", async () => {
    const area = themeArea(null);
    area.selection.themeId = "plugin:theme-fixture-dusk:dusk-malformed";
    const dusk = await load(fixtures.dusk!, area.sdk);
    const status = (await dusk.harness.behavior.callRpc("install.status", {})) as { view: unknown };
    expect(status.view).toMatchObject({ state: "in-use", engine: { key: "colours-only", action: null, palette: "dusk-malformed", features: [] } });
  });

  it("names what dusk-type supplies, fonts only, and dusk-type-plain as colours only", async () => {
    const area = themeArea({ id: "genui-next", enabled: true, status: "running" });
    area.selection.themeId = "plugin:theme-fixture-dusk:dusk-type";
    const dusk = await load(fixtures.dusk!, area.sdk);
    const status = async () => ((await dusk.harness.behavior.callRpc("install.status", {})) as { view: unknown }).view;
    expect(await status()).toMatchObject({ state: "in-use", engine: { key: "engine-check", action: null, palette: "dusk-type", features: ["fonts"] } });
    area.selection.themeId = "plugin:theme-fixture-dusk:dusk-type-plain";
    expect(await status()).toMatchObject({ state: "in-use", engine: { key: "colours-only", action: null, palette: "dusk-type-plain", features: [] } });
  });
});
