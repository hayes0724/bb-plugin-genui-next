import { describe, expect, it } from "vitest";
import { z } from "zod";
import { booleanLeaf, choiceLeaf, defineSettings, numberLeaf } from "./descriptor";
import {
  CONTRACT_FILES,
  contractFiles,
  invalidPresetCases,
  isLocalThemeId,
  type PresetAsset,
  type PresetSection,
  PRESET_VERSION,
  presetEnvelopeJsonSchema,
  presetEnvelopeValidator,
  presetFromValues,
  presetJsonSchema,
  presetValidator,
  presetValues,
  settingsInventory,
  staleContractFiles,
} from "./contract";

const command = (owner: string) => (key: string, value: string) => [owner, "set", key, value];

const view = (glassMax = 1) =>
  defineSettings({
    owner: "view",
    title: "View",
    editor: "view",
    setCommand: command("view"),
    leaves: {
      enabled: booleanLeaf({ label: "On", surface: "layer", default: true }),
      glass: numberLeaf({ label: "Glass", hint: "See-through", surface: "column", min: 0, max: glassMax, step: 0.05, default: 0 }),
    },
  });

const ui = defineSettings({
  owner: "ui",
  title: "UI",
  editor: "ui",
  setCommand: (key, value) => ["ui", ...key.split("."), "set", value],
  leaves: {
    animations: booleanLeaf({ label: "Motion", surface: "blocks", default: true }),
    "style.density": choiceLeaf({
      label: "Density",
      surface: "rows",
      choices: [
        { value: "compact", label: "Compact" },
        { value: "comfortable", label: "Comfortable" },
      ],
      default: "comfortable",
    }),
  },
});

const groups = [view(), ui];
const samples = { "view.enabled": false, "view.glass": 0.5, "ui.animations": false, "ui.style.density": "compact" };

describe("presetValidator", () => {
  const validator = presetValidator(groups);

  it("accepts a sparse preset and an empty one", () => {
    expect(validator.safeParse({ version: 2, themeId: "paper" }).success).toBe(true);
    const sparse = { version: 2, themeId: "paper", settings: { view: { glass: 0.4 }, ui: { style: { density: "compact" } } } };
    expect(validator.parse(sparse)).toEqual(sparse);
  });

  it("is strict: unknown owners, leaves and top-level keys, bad types, ranges and versions fail", () => {
    const bad = [
      { version: 1, themeId: "paper" },
      { version: 2 },
      { version: 2, themeId: "" },
      { version: 2, themeId: "paper", extra: true },
      { version: 2, themeId: "paper", settings: { nope: {} } },
      { version: 2, themeId: "paper", settings: { view: { glas: 0.4 } } },
      { version: 2, themeId: "paper", settings: { view: { glass: 1.5 } } },
      { version: 2, themeId: "paper", settings: { view: { enabled: "true" } } },
      { version: 2, themeId: "paper", settings: { ui: { style: { density: "roomy" } } } },
      { version: 2, themeId: "paper", settings: { ui: { "style.density": "compact" } } },
      { version: 2, themeId: "paper", settings: { view: { glass: null } } },
    ];
    for (const preset of bad) expect(validator.safeParse(preset).success, JSON.stringify(preset)).toBe(false);
  });

  it("reports the failing path", () => {
    const result = validator.safeParse({ version: 2, themeId: "p", settings: { ui: { style: { density: "x" } } } });
    expect(result.success).toBe(false);
    expect(result.error?.issues[0]?.path).toEqual(["settings", "ui", "style", "density"]);
  });

  it("refuses two groups with one owner", () => {
    expect(() => presetValidator([view(), view()])).toThrow(/view/);
  });
});

describe("presetJsonSchema", () => {
  const schema = presetJsonSchema(groups);

  it("carries titles, defaults and bounds from the descriptors", () => {
    expect(schema).toMatchObject({
      $schema: "https://json-schema.org/draft/2020-12/schema",
      type: "object",
      additionalProperties: false,
      required: ["version", "themeId"],
      properties: {
        version: { const: PRESET_VERSION },
        settings: {
          properties: {
            view: {
              title: "View",
              additionalProperties: false,
              properties: {
                glass: { type: "number", minimum: 0, maximum: 1, default: 0, title: "Glass", description: "See-through" },
              },
            },
            ui: { properties: { style: { type: "object", properties: { density: { enum: ["compact", "comfortable"] } } } } },
          },
        },
      },
    });
  });

  it("accepts and refuses exactly what the validator does", () => {
    const fromJson = z.fromJSONSchema(schema as never);
    const validator = presetValidator(groups);
    const presets: unknown[] = [
      presetFromValues(groups, "round-trip", samples),
      { version: 2, themeId: "paper" },
      ...invalidPresetCases(groups).map((entry) => entry.preset),
      { version: 2, themeId: "paper", extra: 1 },
    ];
    for (const preset of presets) {
      expect(fromJson.safeParse(preset).success, JSON.stringify(preset)).toBe(validator.safeParse(preset).success);
    }
  });
});

describe("presetFromValues and presetValues", () => {
  it("nest dotted keys under their owner and flatten them back", () => {
    const preset = presetFromValues(groups, "round-trip", samples);
    expect(preset).toEqual({
      version: 2,
      themeId: "round-trip",
      settings: { view: { enabled: false, glass: 0.5 }, ui: { animations: false, style: { density: "compact" } } },
    });
    expect(presetValues(groups, preset)).toEqual({
      view: { enabled: false, glass: 0.5 },
      ui: { animations: false, "style.density": "compact" },
    });
  });

  it("omits leaves without a value, so the preset stays sparse", () => {
    expect(presetFromValues(groups, "p", { "view.glass": 0.2 })).toEqual({ version: 2, themeId: "p", settings: { view: { glass: 0.2 } } });
    expect(presetValues(groups, { version: 2, themeId: "p" })).toEqual({});
  });

  it("refuses a path no group registered", () => {
    expect(() => presetFromValues(groups, "p", { "view.nope": 1 })).toThrow(/view\.nope/);
  });
});

describe("invalidPresetCases", () => {
  it("covers every leaf, and the validator refuses each case at its path", () => {
    const cases = invalidPresetCases(groups);
    const validator = presetValidator(groups);
    expect(new Set(cases.map((entry) => entry.path))).toEqual(new Set(groups.flatMap((group) => group.list.map((leaf) => leaf.path))));
    for (const entry of cases) {
      const result = validator.safeParse(entry.preset);
      expect(result.success, JSON.stringify(entry)).toBe(false);
      expect(result.error?.issues[0]?.path.join(".")).toBe(`settings.${entry.path}`);
    }
  });
});

describe("settingsInventory", () => {
  it("lists every leaf with owner, scope, surface, editor, default and its set command", () => {
    const inventory = settingsInventory(groups);
    expect(inventory.version).toBe(PRESET_VERSION);
    expect(inventory.leaves.map((leaf) => leaf.path)).toEqual(["view.enabled", "view.glass", "ui.animations", "ui.style.density"]);
    expect(inventory.leaves[1]).toEqual({
      path: "view.glass",
      owner: "view",
      key: "glass",
      kind: "number",
      label: "Glass",
      hint: "See-through",
      scope: "app",
      surface: "column",
      editor: "view",
      default: 0,
      min: 0,
      max: 1,
      step: 0.05,
      cli: "bb genui-next view set glass <value>",
    });
    expect(inventory.leaves[3]).toMatchObject({
      kind: "choice",
      choices: [
        { value: "compact", label: "Compact" },
        { value: "comfortable", label: "Comfortable" },
      ],
      cli: "bb genui-next ui style density set <value>",
    });
  });
});

describe("contractFiles and staleContractFiles", () => {
  it("writes every contract file as stable, newline-terminated JSON", () => {
    const files = contractFiles(groups, samples);
    expect(Object.keys(files).sort()).toEqual([...CONTRACT_FILES].sort());
    for (const text of Object.values(files)) {
      expect(text.endsWith("\n")).toBe(true);
      expect(() => JSON.parse(text)).not.toThrow();
    }
    expect(contractFiles(groups, samples)).toEqual(files);
    expect(JSON.parse(files["contract/fixtures/round-trip.json"]!)).toEqual(presetFromValues(groups, "round-trip", samples));
  });

  it("refuses samples that miss a leaf, name an unknown one or are invalid", () => {
    const { "ui.animations": _missing, ...partial } = samples;
    expect(() => contractFiles(groups, partial)).toThrow(/ui\.animations/);
    expect(() => contractFiles(groups, { ...samples, "ui.nope": 1 })).toThrow(/ui\.nope/);
    expect(() => contractFiles(groups, { ...samples, "view.glass": 3 })).toThrow(/view\.glass/);
  });

  it("finds nothing stale when the committed files match", () => {
    const files = contractFiles(groups, samples);
    expect(staleContractFiles(files, { ...files })).toEqual([]);
  });

  it("flags every file a changed descriptor changes, and missing or extra files", () => {
    const committed = contractFiles(groups, samples);
    const changed = contractFiles([view(0.9), ui], samples);
    // The new maximum moves the schema bound, the inventory and the refused value above it.
    expect(staleContractFiles(changed, committed)).toEqual([
      "contract/fixtures/invalid.json",
      "contract/preset-envelope.schema.json",
      "contract/preset.schema.json",
      "contract/settings.json",
    ]);
    const { "contract/settings.json": _gone, ...missing } = committed;
    expect(staleContractFiles(committed, missing)).toEqual(["contract/settings.json"]);
    expect(staleContractFiles(committed, { ...committed, "contract/old.json": "{}\n" })).toEqual(["contract/old.json"]);
  });

  it("checks a section path's invalid values against what a preset may hold, not the person's schema", () => {
    // The person's layers hold a number; a preset names it by a string, as the
    // background's media is a library id for the person and a content address
    // in a preset.
    const section = (invalid: readonly unknown[]): PresetSection => ({
      owner: "mark",
      title: "Mark",
      paths: [
        {
          path: "mark.ref",
          title: "Reference",
          schema: z.number().nullable(),
          presetSchema: z.string().startsWith("ref:").nullable(),
          default: null,
          jsonSchema: { oneOf: [{ type: "null" }, { type: "string", pattern: "^ref:" }] },
          sample: "ref:a",
          invalid,
        },
      ],
      families: [],
    });
    // 7 is a person's value but no preset's: correctly listed as invalid.
    expect(() => contractFiles(groups, samples, [], [section([7, "a"])])).not.toThrow();
    // "ref:b" is a valid preset value, so listing it as invalid is wrong.
    expect(() => contractFiles(groups, samples, [], [section(["ref:b"])])).toThrow(/mark\.ref accepts values listed as invalid/);
  });
});

// ---- Top-level asset declarations and theme ids ---------------------------------

const poster: PresetAsset = {
  key: "poster",
  owner: "view",
  title: "Poster",
  description: "One named image, or null for none.",
  schema: z.union([z.strictObject({ name: z.string().min(1), file: z.string().startsWith("./") }), z.null()]),
  jsonSchema: {
    oneOf: [
      { type: "null" },
      {
        type: "object",
        additionalProperties: false,
        required: ["name", "file"],
        properties: { name: { type: "string", minLength: 1 }, file: { type: "string", pattern: "^\\./" } },
      },
    ],
  },
  objectKeys: ["name", "file"],
  references: (value) =>
    value !== null && typeof value === "object" ? [{ id: "poster", kind: "file", location: (value as { file: string }).file }] : [],
  example: { name: "Sea", file: "./sea.png" },
  invalid: [{ name: "Sea" }, { name: "", file: "./sea.png" }, { name: "Sea", file: "/etc/sea.png" }, "sea.png", { name: "Sea", file: "./sea.png", extra: 1 }],
};
const assets = [poster];

describe("asset declarations", () => {
  it("are optional top-level keys of the strict validator and the JSON Schema, null included", () => {
    const validator = presetValidator(groups, assets);
    const fromJson = z.fromJSONSchema(presetJsonSchema(groups, assets) as never);
    for (const preset of [
      { version: 2, themeId: "paper" },
      { version: 2, themeId: "paper", poster: null },
      { version: 2, themeId: "paper", poster: { name: "Sea", file: "./sea.png" }, settings: { view: { glass: 0.2 } } },
    ]) {
      expect(validator.safeParse(preset).success, JSON.stringify(preset)).toBe(true);
      expect(fromJson.safeParse(preset).success, JSON.stringify(preset)).toBe(true);
    }
    for (const value of poster.invalid) {
      const preset = { version: 2, themeId: "paper", poster: value };
      expect(validator.safeParse(preset).success, JSON.stringify(value)).toBe(false);
      expect(fromJson.safeParse(preset).success, JSON.stringify(value)).toBe(false);
    }
    // Without the declaration the key is unknown, and the strict validator refuses it.
    expect(presetValidator(groups).safeParse({ version: 2, themeId: "paper", poster: null }).success).toBe(false);
  });

  it("are listed in the inventory, the round-trip fixture and the invalid cases", () => {
    expect(settingsInventory(groups, assets).assets).toEqual([
      { key: "poster", owner: "view", title: "Poster", description: "One named image, or null for none." },
    ]);
    const files = contractFiles(groups, samples, assets);
    expect(JSON.parse(files["contract/fixtures/round-trip.json"]!).poster).toEqual(poster.example);
    const cases = invalidPresetCases(groups, assets).filter((entry) => entry.path === "poster");
    expect(cases.map((entry) => entry.value)).toEqual(poster.invalid);
    for (const entry of cases) expect(presetValidator(groups, assets).safeParse(entry.preset).success).toBe(false);
  });

  it("refuse a key that clashes with the document's own keys or another declaration", () => {
    for (const key of ["version", "themeId", "settings"]) {
      expect(() => presetValidator(groups, [{ ...poster, key }])).toThrow(new RegExp(key));
    }
    expect(() => presetValidator(groups, [poster, poster])).toThrow(/poster/);
  });
});

describe("theme ids", () => {
  it("accept BB's manifest theme id form only", () => {
    for (const id of ["matrix", "Tokyo-Night", "paper.v2", "a_b", "0", "x".repeat(64)]) expect(isLocalThemeId(id), id).toBe(true);
    for (const id of ["", "-matrix", ".hidden", "plugin:theme:matrix", "a b", "x".repeat(65), "naïve"]) {
      expect(isLocalThemeId(id), id).toBe(false);
    }
  });

  it("are checked by the author validator and the JSON Schema", () => {
    const fromJson = z.fromJSONSchema(presetJsonSchema(groups) as never);
    for (const themeId of ["plugin:x:paper", "-paper", "x".repeat(65)]) {
      expect(presetValidator(groups).safeParse({ version: 2, themeId }).success, themeId).toBe(false);
      expect(fromJson.safeParse({ version: 2, themeId }).success, themeId).toBe(false);
    }
  });
});

describe("preset.get envelopes", () => {
  const preset = { version: 2, themeId: "paper", poster: null, settings: { view: { glass: 0.2 } } };
  const accepted = [
    { envelopeVersion: 1, themeId: "paper", status: "ok", preset },
    { envelopeVersion: 1, themeId: "paper", status: "none" },
    { envelopeVersion: 1, themeId: "paper", status: "unavailable", reason: "invalid_preset" },
    { envelopeVersion: 1, themeId: "paper", status: "unavailable", reason: "invalid_preset", path: "settings.view.glass", message: "Too high." },
  ];
  const refused: Array<[string, unknown]> = [
    ["an ok without a preset", { envelopeVersion: 1, themeId: "paper", status: "ok" }],
    ["a none with a preset", { envelopeVersion: 1, themeId: "paper", status: "none", preset }],
    ["an unavailable without a reason", { envelopeVersion: 1, themeId: "paper", status: "unavailable" }],
    ["a reason that is not snake case", { envelopeVersion: 1, themeId: "paper", status: "unavailable", reason: "Bad data" }],
    ["another envelope version", { envelopeVersion: 2, themeId: "paper", status: "none" }],
    ["an unknown status", { envelopeVersion: 1, themeId: "paper", status: "pending" }],
    ["an extra key", { envelopeVersion: 1, themeId: "paper", status: "none", note: 1 }],
    ["a full theme id", { envelopeVersion: 1, themeId: "plugin:x:paper", status: "none" }],
    ["an invalid preset", { envelopeVersion: 1, themeId: "paper", status: "ok", preset: { ...preset, settings: { view: { glass: 2 } } } }],
    ["a bare preset", preset],
  ];

  it("accept ok, none and unavailable in the validator and the JSON Schema alike", () => {
    const validator = presetEnvelopeValidator(groups, assets);
    const fromJson = z.fromJSONSchema(presetEnvelopeJsonSchema(groups, assets) as never);
    for (const envelope of accepted) {
      expect(validator.safeParse(envelope).success, JSON.stringify(envelope)).toBe(true);
      expect(fromJson.safeParse(envelope).success, JSON.stringify(envelope)).toBe(true);
    }
    for (const [name, envelope] of refused) {
      expect(validator.safeParse(envelope).success, name).toBe(false);
      expect(fromJson.safeParse(envelope).success, name).toBe(false);
    }
  });

  it("refuse an ok whose preset names another theme", () => {
    const mismatch = { envelopeVersion: 1, themeId: "paper", status: "ok", preset: { ...preset, themeId: "ink" } };
    const result = presetEnvelopeValidator(groups, assets).safeParse(mismatch);
    expect(result.success).toBe(false);
    expect(result.error?.issues.map((issue) => issue.path.join("."))).toEqual(["preset.themeId"]);
  });
});
