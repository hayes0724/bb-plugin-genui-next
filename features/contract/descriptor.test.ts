import { describe, expect, it } from "vitest";
import { z } from "zod";
import { FAMILY_JSON, familySchema } from "../fonts/format";
import { presetJsonSchema, presetValidator } from "./contract";
import {
  FAMILY_DEFAULT_TEXT,
  booleanLeaf,
  choiceLeaf,
  defineSettings,
  familyLeaf,
  invalidTexts,
  invalidValues,
  leafValuesText,
  numberLeaf,
  type SettingsValues,
} from "./descriptor";

const demo = () =>
  defineSettings({
    owner: "demo",
    title: "Demo",
    editor: "demo",
    setCommand: (key, value) => ["demo", "set", key, value],
    leaves: {
      enabled: booleanLeaf({ label: "On", surface: "demo layer", default: true }),
      mode: choiceLeaf({
        label: "Mode",
        surface: "demo panels",
        choices: [
          { value: "a", label: "Mode A" },
          { value: "b-c", label: "Mode B" },
        ],
        default: "a",
      }),
      level: numberLeaf({ label: "Level", hint: "How much", surface: "demo media", min: 0.1, max: 1, step: 0.05, default: 1 }),
    },
  });

describe("defineSettings", () => {
  it("binds owner, key, path, editor and the app-wide scope to every leaf, in order", () => {
    const group = demo();
    expect(group.list.map((leaf) => [leaf.path, leaf.owner, leaf.key, leaf.editor, leaf.scope])).toEqual([
      ["demo.enabled", "demo", "enabled", "demo", "app"],
      ["demo.mode", "demo", "mode", "demo", "app"],
      ["demo.level", "demo", "level", "demo", "app"],
    ]);
    expect(group.leaves.level.hint).toBe("How much");
    expect(group.keys).toEqual(["enabled", "mode", "level"]);
  });

  it("derives frozen defaults in registration order", () => {
    const group = demo();
    const expected: SettingsValues<typeof group> = { enabled: true, mode: "a", level: 1 };
    expect(group.defaults).toEqual(expected);
    expect(Object.keys(group.defaults)).toEqual(["enabled", "mode", "level"]);
    expect(Object.isFrozen(group.defaults)).toBe(true);
  });

  it("derives a strict schema and a strict partial patch schema", () => {
    const group = demo();
    expect(group.schema.parse({ enabled: false, mode: "b-c", level: 0.5 })).toEqual({ enabled: false, mode: "b-c", level: 0.5 });
    expect(group.schema.safeParse({ enabled: false, mode: "b-c" }).success).toBe(false);
    expect(group.schema.safeParse({ ...group.defaults, extra: 1 }).success).toBe(false);
    expect(group.patchSchema.parse({ level: 0.1 })).toEqual({ level: 0.1 });
    expect(group.patchSchema.parse({})).toEqual({});
    expect(group.patchSchema.safeParse({ level: 0.05 }).success).toBe(false);
    expect(group.patchSchema.safeParse({ mode: "z" }).success).toBe(false);
    expect(group.patchSchema.safeParse({ nope: true }).success).toBe(false);
  });

  it("builds the set command for a leaf", () => {
    expect(demo().command("level", "0.5")).toEqual(["demo", "set", "level", "0.5"]);
  });

  it("refuses a malformed descriptor when it is defined", () => {
    const base = { title: "Demo", editor: "demo", setCommand: () => [] };
    const flag = booleanLeaf({ label: "On", surface: "layer", default: true });
    expect(() => defineSettings({ ...base, owner: "Demo", leaves: { flag } })).toThrow(/owner/);
    expect(() => defineSettings({ ...base, owner: "demo", leaves: { "Bad-key": flag } })).toThrow(/key/);
    expect(() => defineSettings({ ...base, owner: "demo", leaves: {} })).toThrow(/at least one/);
    expect(() =>
      defineSettings({ ...base, owner: "demo", leaves: { flag: booleanLeaf({ label: "", surface: "layer", default: true }) } }),
    ).toThrow(/label/);
    expect(() =>
      defineSettings({ ...base, owner: "demo", leaves: { flag: booleanLeaf({ label: "On", surface: " ", default: true }) } }),
    ).toThrow(/surface/);
    expect(() =>
      defineSettings({
        ...base,
        owner: "demo",
        leaves: { level: numberLeaf({ label: "L", surface: "s", min: 0, max: 1, step: 0.1, default: 2 }) },
      }),
    ).toThrow(/default/);
    expect(() =>
      defineSettings({
        ...base,
        owner: "demo",
        leaves: { level: numberLeaf({ label: "L", surface: "s", min: 1, max: 1, step: 0.1, default: 1 }) },
      }),
    ).toThrow(/min/);
    expect(() =>
      defineSettings({
        ...base,
        owner: "demo",
        leaves: { level: numberLeaf({ label: "L", surface: "s", min: 0, max: 1, step: 0, default: 1 }) },
      }),
    ).toThrow(/step/);
    expect(() =>
      defineSettings({
        ...base,
        owner: "demo",
        leaves: {
          mode: choiceLeaf({ label: "M", surface: "s", choices: [{ value: "a", label: "A" }, { value: "a", label: "B" }], default: "a" }),
        },
      }),
    ).toThrow(/choice/);
    expect(() =>
      defineSettings({
        ...base,
        owner: "demo",
        leaves: { style: flag, "style.density": flag },
      }),
    ).toThrow(/style/);
  });
});

describe("parseText (the CLI's text form)", () => {
  it("reads booleans in every accepted spelling and refuses anything else", () => {
    const group = demo();
    for (const text of ["true", "On", " yes ", "1"]) expect(group.parseText("enabled", text)).toEqual({ ok: true, value: true });
    for (const text of ["false", "OFF", "no", "0"]) expect(group.parseText("enabled", text)).toEqual({ ok: true, value: false });
    expect(group.parseText("enabled", "maybe")).toEqual({ ok: false, message: "enabled must be true or false." });
  });

  it("reads numbers and refuses blanks and non-numbers; the range is the schema's job", () => {
    const group = demo();
    expect(group.parseText("level", "0.25")).toEqual({ ok: true, value: 0.25 });
    expect(group.parseText("level", "7")).toEqual({ ok: true, value: 7 });
    for (const text of ["", " ", "abc", "Infinity"]) {
      expect(group.parseText("level", text)).toEqual({ ok: false, message: "level must be a number." });
    }
  });

  it("passes a choice through as text for the schema to check", () => {
    expect(demo().parseText("mode", "zzz")).toEqual({ ok: true, value: "zzz" });
  });
});

describe("per-kind helpers", () => {
  it("describes allowed values the way the docs write them", () => {
    const group = demo();
    expect(group.list.map(leafValuesText)).toEqual(["boolean", "`a`, `b-c`", "number 0.1–1"]);
  });

  it("lists JSON values each leaf must refuse, all rejected by its schema", () => {
    const group = demo();
    for (const leaf of group.list) {
      const values = invalidValues(leaf);
      expect(values.length, leaf.path).toBeGreaterThanOrEqual(3);
      for (const value of values) expect(leaf.schema.safeParse(value).success, `${leaf.path} ${JSON.stringify(value)}`).toBe(false);
    }
    expect(invalidValues(group.leaves.level)).toEqual(expect.arrayContaining([0.05, 1.05]));
  });

  it("lists CLI texts each leaf must refuse", () => {
    const group = demo();
    for (const leaf of group.list) {
      for (const text of invalidTexts(leaf)) {
        const parsed = group.parseText(leaf.key, text);
        const accepted = parsed.ok && leaf.schema.safeParse(parsed.value).success;
        expect(accepted, `${leaf.path} ${text}`).toBe(false);
      }
    }
  });
});

describe("family leaves", () => {
  const fonts = () =>
    defineSettings({
      owner: "type",
      title: "Type",
      editor: "type",
      setCommand: (key, value) => ["type", "set", key, value],
      leaves: {
        mono: familyLeaf({ label: "Code font", surface: "code", default: null, name: { schema: familySchema, json: FAMILY_JSON } }),
      },
    });

  it("holds a family name or null, by the feature's name rule", () => {
    const leaf = fonts().leaves.mono;
    for (const value of [null, "Inter", "JetBrains Mono"]) expect(leaf.schema.safeParse(value).success, String(value)).toBe(true);
    for (const value of ["", "   ", 'A"B', 7, false, undefined]) expect(leaf.schema.safeParse(value).success, String(value)).toBe(false);
    expect(fonts().defaults).toEqual({ mono: null });
  });

  it("reads the CLI text `default` as null and passes any other text to the schema", () => {
    const group = fonts();
    expect(group.parseText("mono", FAMILY_DEFAULT_TEXT)).toEqual({ ok: true, value: null });
    expect(group.parseText("mono", "Fira Code")).toEqual({ ok: true, value: "Fira Code" });
    expect(group.parseText("mono", "")).toEqual({ ok: true, value: "" });
  });

  it("lists values and texts its schema refuses, and says what it takes", () => {
    const group = fonts();
    const leaf = group.leaves.mono;
    for (const value of invalidValues(leaf)) expect(leaf.schema.safeParse(value).success, JSON.stringify(value)).toBe(false);
    for (const text of invalidTexts(leaf)) {
      const parsed = group.parseText("mono", text);
      expect(parsed.ok && leaf.schema.safeParse(parsed.value).success, text).toBe(false);
    }
    expect(leafValuesText(leaf)).toBe("family name, or null for BB's stack");
  });

  it("refuses a default the name rule refuses", () => {
    expect(() =>
      defineSettings({
        owner: "type",
        title: "Type",
        editor: "type",
        setCommand: (key, value) => ["type", "set", key, value],
        leaves: { mono: familyLeaf({ label: "Code font", surface: "code", default: "A;B", name: { schema: familySchema, json: FAMILY_JSON } }) },
      }),
    ).toThrow(/default "A;B" is not allowed/);
  });

  it("writes the same rule into the author JSON Schema", () => {
    const schema = z.fromJSONSchema(presetJsonSchema([fonts()]) as never);
    const preset = (mono: unknown) => ({ version: 2, themeId: "paper", settings: { type: { mono } } });
    for (const value of [null, "Inter"]) expect(schema.safeParse(preset(value)).success, String(value)).toBe(true);
    for (const value of ["", 'A"B', 7]) expect(schema.safeParse(preset(value)).success, String(value)).toBe(false);
    expect(presetValidator([fonts()]).safeParse(preset("Inter")).success).toBe(true);
  });
});
