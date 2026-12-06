// Every entry point that reads, writes, validates, publishes or converts an
// appearance path, one row each, driven with family paths whose IDs contain
// dots. A family key is the whole rest of the path; an entry point that looks
// paths up any other way than the shared lookup (specFor, treeSegments) drops
// these paths, or splits `acme.reports/table@1` at its dots, and its row fails.
import { readFileSync } from "node:fs";
import Database from "better-sqlite3";
import { afterEach, describe, expect, it } from "vitest";
import { z } from "zod";
import { backgroundCopy } from "../background/legacy-copy";
import {
  ENVELOPE_VERSION,
  presetFromValues,
  presetJsonSchema,
  presetValidator,
  presetValues,
  registryLookup,
  settingsInventory,
  type Preset,
} from "../contract/contract";
import { readPresetAnswer } from "../contract/envelope";
import { componentPath, componentStylePath, bindingPath, LIBRARIES_PATH } from "../genui/paths";
import { createCatalogTable } from "../genui/persist";
import { createGenuiService } from "../genui/service";
import { component, envFor, pack } from "../genui/test-fixtures";
import { MIGRATIONS } from "../migrations";
import { presetAssets, presetSections, settingsGroups } from "../settings";
import { createPathLookup } from "./lookup";
import { appearanceFamilies, appearancePaths } from "./paths";
import { createAppearanceStore, type AppearanceStore, type LegacyCopy } from "./store";

const DOTTED = "acme.reports/table@1";
const PLAIN = "core/card@1";
const ON = componentPath(DOTTED);
const BIND = bindingPath(DOTTED);
const STYLE = componentStylePath(DOTTED, "surface");
const PLAIN_ON = componentPath(PLAIN);

const opened: Database.Database[] = [];
afterEach(() => opened.splice(0).forEach((db) => db.close()));

function database(): Database.Database {
  const db = new Database(":memory:");
  opened.push(db);
  for (const statement of MIGRATIONS) db.exec(statement);
  return db;
}

const packs = [pack("acme.reports", [component(DOTTED, { alias: "AcmeTable", style: ["surface"] })]), pack("core", [component(PLAIN)])];

function open(db: Database.Database, copy: LegacyCopy = backgroundCopy) {
  const catalog = createCatalogTable({ env: envFor(packs), builtins: packs });
  const store = createAppearanceStore(db, { paths: appearancePaths, families: appearanceFamilies, copy, catalog });
  store.start();
  return { store, genui: createGenuiService(db, store, catalog) };
}

const basis = (store: AppearanceStore) => {
  const view = store.read();
  return { epoch: view.epoch, revision: view.revision };
};

const contract = { groups: settingsGroups, assets: presetAssets, sections: presetSections };
const lookup = registryLookup(settingsGroups, presetSections);
/** A preset suggesting the three family paths, as a theme author writes it. */
const authored: Preset = {
  version: 2,
  themeId: "paper",
  settings: {
    genui: {
      libraries: ["acme.reports", "core"],
      components: { [DOTTED]: false, [PLAIN]: true },
      bindings: { [DOTTED]: "acme.reports.alt" },
      componentStyle: { [DOTTED]: { surface: "raised" } },
    },
  },
};
const authoredValues = {
  [LIBRARIES_PATH]: ["acme.reports", "core"],
  [ON]: false,
  [PLAIN_ON]: true,
  [BIND]: "acme.reports.alt",
  [STYLE]: "raised",
};

describe("every entry point takes family paths through the shared lookup", () => {
  const rows: Array<[string, () => void]> = [
    [
      "the lookup: specFor and treeSegments keep a dotted ID whole",
      () => {
        expect(lookup.specFor(ON)).toMatchObject({ kind: "personal", family: { key: DOTTED } });
        expect(lookup.treeSegments(ON)).toEqual(["genui", "components", DOTTED]);
        expect(lookup.treeSegments(STYLE)).toEqual(["genui", "componentStyle", DOTTED, "surface"]);
        expect(lookup.treeSegments(componentPath(PLAIN))).toEqual(["genui", "components", PLAIN]);
        expect(lookup.specFor(`${componentStylePath(DOTTED, "surface")}x`)).toBeUndefined();
      },
    ],
    [
      "store: a checked write stores the path whole in the base",
      () => {
        const { store } = open(database());
        const { value } = store.transact((tx) => tx.write({ expected: basis(store), set: { [ON]: true, [STYLE]: "raised" }, cause: "edit" }));
        expect(value).toEqual({ ok: true, changed: true });
        expect(store.read().layers.base).toEqual({ [ON]: true, [STYLE]: "raised" });
      },
    ],
    [
      "store: a blind write and a checked inherit",
      () => {
        const { store } = open(database());
        store.transact((tx) => tx.write({ expected: null, set: { [BIND]: "acme.reports.alt" }, cause: "edit" }));
        expect(store.read().values[BIND]).toBe("acme.reports.alt");
        store.transact((tx) => tx.write({ expected: basis(store), inherit: [BIND], cause: "edit" }));
        expect(store.read().layers.base).toEqual({});
      },
    ],
    [
      "store: publishPreset keeps family suggestions and resolution reads them by kind",
      () => {
        const { store } = open(database());
        store.transact((tx) => tx.write({ expected: null, set: { [ON]: true }, cause: "edit" }));
        const claim = store.claim("theme:paper");
        expect(store.publishPreset({ ...claim, activation: { identity: "theme:paper" }, preset: authoredValues })).toMatchObject({
          ok: true,
          dropped: [],
        });
        const view = store.read();
        expect(view.layers.preset).toEqual(authoredValues);
        expect(view.values).toMatchObject({ [ON]: true, [PLAIN_ON]: true, [STYLE]: "raised" });
        expect(view.sources).toMatchObject({ [ON]: "base", [PLAIN_ON]: "preset", [STYLE]: "preset" });
      },
    ],
    [
      "store: the seed and the legacy import take themed family paths and never personal ones",
      () => {
        const text = JSON.stringify({ [ON]: false, [STYLE]: "raised" });
        const copy: LegacyCopy = { read: () => text, parse: (value) => JSON.parse(value), write: () => "{}" };
        const { store } = open(database(), copy);
        expect(store.read().layers.base).toEqual({ [STYLE]: "raised" });
      },
    ],
    [
      "contract: the strict validator and the author JSON Schema accept the authored preset and refuse a malformed key",
      () => {
        const validator = presetValidator(settingsGroups, presetAssets, presetSections);
        const fromJson = z.fromJSONSchema(presetJsonSchema(settingsGroups, presetAssets, presetSections) as never);
        expect(validator.safeParse(authored).success).toBe(true);
        expect(fromJson.safeParse(authored).success).toBe(true);
        const bad = { ...authored, settings: { genui: { components: { "acme.reports/table": true } } } };
        expect(validator.safeParse(bad).success).toBe(false);
        expect(fromJson.safeParse(bad).success).toBe(false);
      },
    ],
    [
      "contract: values → preset → values round-trips, dotted and plain IDs alike",
      () => {
        const preset = presetFromValues(settingsGroups, "paper", authoredValues, presetSections);
        expect(preset.settings!.genui).toEqual(authored.settings!.genui);
        expect(presetValues(settingsGroups, preset, presetSections)).toEqual({
          genui: {
            libraries: ["acme.reports", "core"],
            [`components.${DOTTED}`]: false,
            [`components.${PLAIN}`]: true,
            [`bindings.${DOTTED}`]: "acme.reports.alt",
            [`componentStyle.${DOTTED}.surface`]: "raised",
          },
        });
      },
    ],
    [
      "contract: the inventory and the vendored round-trip fixture carry the families",
      () => {
        expect(settingsInventory(settingsGroups, presetAssets, presetSections).sections).toContainEqual(
          expect.objectContaining({ path: "genui.components.<id>", kind: "personal", family: true }),
        );
        // The vendored fixture; features/settings.test.tsx keeps it equal to what contractFiles generates.
        const fixture = JSON.parse(readFileSync(new URL("../../contract/fixtures/round-trip.json", import.meta.url), "utf8"));
        expect(Object.keys(fixture.settings.genui.components)).toContain("acme.reports/test-summary@1");
        expect(Object.keys(fixture.settings.genui.componentStyle)).toEqual(["acme.reports/test-summary@1"]);
      },
    ],
    [
      "reader: readPresetAnswer takes family entries whole and reports unknown keys as unsupported",
      () => {
        const answer = (preset: unknown) => ({ envelopeVersion: ENVELOPE_VERSION, themeId: "paper", status: "ok", preset });
        const reading = readPresetAnswer(contract, "paper", answer(authored));
        expect(reading).toMatchObject({ status: "ok", values: authoredValues, unsupported: [] });
        const odd = { ...authored, settings: { genui: { components: { [DOTTED]: true, "Not An Id": true }, componentStyle: { [DOTTED]: { gap: 1 } } } } };
        expect(readPresetAnswer(contract, "paper", answer(odd))).toMatchObject({
          status: "ok",
          values: { [ON]: true },
          unsupported: [{ path: `settings.genui.componentStyle.${DOTTED}.gap` }, { path: "settings.genui.components.Not An Id" }],
        });
        expect(readPresetAnswer(contract, "paper", answer({ ...authored, settings: { genui: { components: { [DOTTED]: "yes" } } } }))).toMatchObject({
          status: "unavailable",
          reason: "invalid_preset",
          path: `preset.settings.genui.components.${DOTTED}`,
        });
      },
    ],
  ];
  it.each(rows)("%s", (_name, check) => check());

  it("end to end: a theme preset's dotted suggestions are read, published and resolve as suggestions", () => {
    const { store, genui } = open(database());
    const reading = readPresetAnswer(contract, "paper", { envelopeVersion: ENVELOPE_VERSION, themeId: "paper", status: "ok", preset: authored });
    if (reading.status !== "ok") throw new Error(reading.status);
    const claim = store.claim("theme:paper");
    expect(store.publishPreset({ ...claim, activation: { identity: "theme:paper" }, preset: { ...reading.values } })).toMatchObject({
      ok: true,
      dropped: [],
    });
    const { active } = genui.read();
    expect(active.entries.get(DOTTED)).toMatchObject({ status: "component-off", style: { surface: "raised" } });
    expect(active.callable).toEqual([PLAIN]);
  });
});

describe("per-layer schemas through the shared lookup", () => {
  const CONTENT = `sha256:${"ab".repeat(32)}`;
  const MARKER = { failed: "blocked", source: { url: "https://example.com/a.mp4" } };
  const ID = "0a1b2c3d4e5f60718293a4b5";
  const storeLookup = createPathLookup(appearancePaths, appearanceFamilies);

  function withEntry(db: Database.Database, hash: string) {
    db.prepare(
      `INSERT INTO background_media (id, name, kind, mime, size, bytes, source, source_url, created_at, content_hash)
       VALUES (?, 'clip', 'video', 'video/mp4', 1, x'00', 'upload', NULL, 1, ?)`,
    ).run(ID, hash);
  }

  const rows: Array<[string, () => void]> = [
    [
      "the lookup: background.media takes an id in the person's layers and content, a marker or null in the preset",
      () => {
        const spec = storeLookup.specFor("background.media")!;
        for (const value of [CONTENT, MARKER, null]) expect(spec.presetSchema.safeParse(value).success, JSON.stringify(value)).toBe(true);
        expect(spec.presetSchema.safeParse(ID).success).toBe(false);
        expect(spec.schema.safeParse(ID).success).toBe(true);
        expect(spec.schema.safeParse(CONTENT).success).toBe(false);
        expect(spec.schema.safeParse(MARKER).success).toBe(false);
      },
    ],
    [
      "the lookup: a settings leaf and a family path use one schema in every layer",
      () => {
        for (const path of ["background.opacity", ON, STYLE]) {
          const spec = storeLookup.specFor(path)!;
          expect(spec.presetSchema, path).toBe(spec.schema);
        }
        const contractSpec = lookup.specFor("background.opacity")!;
        expect(contractSpec.presetSchema).toBe(contractSpec.schema);
      },
    ],
    [
      "store: a write takes the person's schema; publishPreset the preset's",
      () => {
        const db = database();
        withEntry(db, CONTENT);
        const { store } = open(db);
        const { value } = store.transact((tx) => tx.write({ expected: null, set: { "background.media": CONTENT }, cause: "media" }));
        expect(value).toMatchObject({ ok: false, code: "invalid" });
        const claim = store.claim("theme:paper");
        const outcome = store.publishPreset({ ...claim, activation: { identity: "theme:paper" }, preset: { "background.media": ID } });
        expect(outcome.ok && outcome.dropped.map((entry) => entry.path)).toEqual(["background.media"]);
      },
    ],
    [
      "store: resolution reads the preset layer with the preset's schema and resolves content through the slot",
      () => {
        const db = database();
        withEntry(db, CONTENT);
        const { store } = open(db);
        const claim = store.claim("theme:paper");
        store.publishPreset({ ...claim, activation: { identity: "theme:paper" }, preset: { "background.media": CONTENT } });
        expect(store.read()).toMatchObject({ values: { "background.media": ID }, sources: { "background.media": "preset" } });
      },
    ],
  ];
  it.each(rows)("%s", (_name, check) => check());
});
