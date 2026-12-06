// The fonts preset asset: its schema and JSON Schema agree on the example and
// the invalid fixtures, it names one reference per file, and it composes with
// the contract helpers under an explicit asset list (it is not registered in
// presetAssets until theme sync wires it).
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { invalidPresetCases, presetJsonSchema, presetValidator } from "../contract/contract";
import { presetAssets, settingsGroups } from "../settings";
import { fontsAsset } from "./preset";

const fromJson = z.fromJSONSchema(fontsAsset.jsonSchema as never);
const face = (source: Record<string, unknown>, weight: unknown = 400, style = "normal") => ({ ...source, weight, style });

const valid: unknown[] = [
  null,
  [{ family: "Georgia", system: true }],
  [{ family: "Inter", files: [face({ file: "./fonts/inter.woff2" }, "100 900")] }],
  [{ family: "Inter", files: [face({ url: "https://example.com/inter.woff2?v=4" }, 700, "italic")] }],
  [{ family: "Noto Sans 日本語", files: [face({ file: "./a.ttf" }, 1), face({ file: "./b.otf" }, 1000)] }],
  [{ family: "x".repeat(120), system: true }],
  Array.from({ length: 24 }, (_, i) => ({ family: `F${i}`, system: true })),
];

const invalid: Array<[string, unknown]> = [
  ["an empty list", []],
  ["25 families", Array.from({ length: 25 }, (_, i) => ({ family: `F${i}`, system: true }))],
  ["a family with neither system nor files", [{ family: "Georgia" }]],
  ["system: false", [{ family: "Georgia", system: false }]],
  ["both system and files", [{ family: "Sans", system: true, files: [face({ file: "./a.woff2" })] }]],
  ["an empty family", [{ family: "", system: true }]],
  ["a blank family", [{ family: "   ", system: true }]],
  ["a family of 121 characters", [{ family: "x".repeat(121), system: true }]],
  ...['"', "\\", ";", "{", "}", "<", ">", "\n", "\u0085"].map((c): [string, unknown] => [
    `a family with ${JSON.stringify(c)}`,
    [{ family: `A${c}B`, system: true }],
  ]),
  ["no files", [{ family: "Sans", files: [] }]],
  ["25 files", [{ family: "Sans", files: Array.from({ length: 25 }, (_, i) => face({ file: `./f${i}.woff2` })) }]],
  ["a weight of 0", [{ family: "Sans", files: [face({ file: "./a.woff2" }, 0)] }]],
  ["a weight of 1001", [{ family: "Sans", files: [face({ file: "./a.woff2" }, 1001)] }]],
  ["a fractional weight", [{ family: "Sans", files: [face({ file: "./a.woff2" }, 400.5)] }]],
  ["a weight name", [{ family: "Sans", files: [face({ file: "./a.woff2" }, "bold")] }]],
  ["a weight as one number in a string", [{ family: "Sans", files: [face({ file: "./a.woff2" }, "400")] }]],
  ["a weight range with two spaces", [{ family: "Sans", files: [face({ file: "./a.woff2" }, "100  900")] }]],
  ["no weight", [{ family: "Sans", files: [{ file: "./a.woff2", style: "normal" }] }]],
  ["an oblique style", [{ family: "Sans", files: [face({ file: "./a.woff2" }, 400, "oblique")] }]],
  ["both file and url", [{ family: "Sans", files: [face({ file: "./a.woff2", url: "https://example.com/a.woff2" })] }]],
  ["neither file nor url", [{ family: "Sans", files: [face({})] }]],
  ["a file escaping the package", [{ family: "Sans", files: [face({ file: "./../a.woff2" })] }]],
  ["a parent segment inside", [{ family: "Sans", files: [face({ file: "./fonts/../../a.woff2" })] }]],
  ["an absolute file", [{ family: "Sans", files: [face({ file: "/usr/share/fonts/a.ttf" })] }]],
  ["a bare file", [{ family: "Sans", files: [face({ file: "a.woff2" })] }]],
  ["a backslash", [{ family: "Sans", files: [face({ file: "./fonts\\a.woff2" })] }]],
  ["a non-http url", [{ family: "Sans", files: [face({ url: "file:///etc/fonts/a.ttf" })] }]],
  ["a url with spaces", [{ family: "Sans", files: [face({ url: "https://example.com/a b.woff2" })] }]],
  ["an extra key on a face", [{ family: "Sans", files: [{ ...face({ file: "./a.woff2" }), display: "swap" }] }]],
  ["an extra key on a family", [{ family: "Sans", system: true, fallback: "serif" }]],
  ["one family not in a list", { family: "Sans", system: true }],
  ["a string", "Inter"],
];

describe("the fonts asset", () => {
  it.each(valid.map((value) => [JSON.stringify(value).slice(0, 80), value]))("accepts %s in the validator and the JSON Schema", (_, value) => {
    expect(fontsAsset.schema.safeParse(value).success).toBe(true);
    expect(fromJson.safeParse(value).success).toBe(true);
  });

  it.each(invalid)("refuses %s in the validator and the JSON Schema", (_, value) => {
    expect(fontsAsset.schema.safeParse(value).success).toBe(false);
    expect(fromJson.safeParse(value).success).toBe(false);
  });

  it("refuses a weight range that runs high to low (the validator only: JSON Schema cannot compare)", () => {
    expect(fontsAsset.schema.safeParse([{ family: "Sans", files: [face({ file: "./a.woff2" }, "900 100")] }]).success).toBe(false);
    expect(fontsAsset.schema.safeParse([{ family: "Sans", files: [face({ file: "./a.woff2" }, "400 400")] }]).success).toBe(false);
  });

  it("refuses more than 24 files across families (the validator only: JSON Schema cannot count across families)", () => {
    const files = (count: number, prefix: string) => Array.from({ length: count }, (_, i) => face({ file: `./${prefix}${i}.woff2` }));
    const at = (a: number, b: number) => [
      { family: "Sans", files: files(a, "s") },
      { family: "Serif", files: files(b, "r") },
      { family: "Georgia", system: true },
    ];
    expect(fontsAsset.schema.safeParse(at(12, 12)).success).toBe(true);
    const over = fontsAsset.schema.safeParse(at(12, 13));
    expect(over.success).toBe(false);
    expect(over.error?.issues[0]?.message).toBe("A preset declares at most 24 font files in all.");
    expect(fromJson.safeParse(at(12, 13)).success, "JSON Schema caps each family only").toBe(true);
  });

  it("accepts its example and refuses each of its invalid fixtures in both", () => {
    expect(fontsAsset.schema.safeParse(fontsAsset.example).success).toBe(true);
    expect(fromJson.safeParse(fontsAsset.example).success).toBe(true);
    for (const value of fontsAsset.invalid) {
      expect(fontsAsset.schema.safeParse(value).success, JSON.stringify(value)).toBe(false);
      expect(fromJson.safeParse(value).success, JSON.stringify(value)).toBe(false);
    }
  });

  it("names one reference per file, fonts/<family>/<file>, and none for system families or null", () => {
    expect(fontsAsset.references(null)).toEqual([]);
    expect(
      fontsAsset.references([
        { family: "Georgia", system: true },
        { family: "Inter", files: [face({ file: "./inter.woff2" }), face({ url: "https://example.com/i.woff2" }, 400, "italic")] },
        { family: "Mono", files: [face({ file: "./mono.ttf" })] },
      ]),
    ).toEqual([
      { id: "fonts/1/0", kind: "file", location: "./inter.woff2" },
      { id: "fonts/1/1", kind: "url", location: "https://example.com/i.woff2" },
      { id: "fonts/2/0", kind: "file", location: "./mono.ttf" },
    ]);
  });

  it("belongs to fonts and reads its array value strictly", () => {
    expect([fontsAsset.key, fontsAsset.owner, fontsAsset.objectKeys, fontsAsset.v1NullMeansOmitted]).toEqual(["fonts", "fonts", [], undefined]);
  });

  it("composes with the contract helpers under an explicit asset list, and is not registered yet", () => {
    const assets = [...presetAssets, fontsAsset];
    const validator = presetValidator(settingsGroups, assets);
    const schema = z.fromJSONSchema(presetJsonSchema(settingsGroups, assets) as never);
    for (const preset of [
      { version: 2, themeId: "paper" },
      { version: 2, themeId: "paper", fonts: null },
      { version: 2, themeId: "paper", fonts: fontsAsset.example },
    ]) {
      expect(validator.safeParse(preset).success, JSON.stringify(preset)).toBe(true);
      expect(schema.safeParse(preset).success, JSON.stringify(preset)).toBe(true);
    }
    const cases = invalidPresetCases(settingsGroups, assets).filter((entry) => entry.path === "fonts");
    expect(cases.map((entry) => entry.value)).toEqual(fontsAsset.invalid);
    for (const entry of cases) {
      expect(validator.safeParse(entry.preset).success).toBe(false);
      expect(schema.safeParse(entry.preset).success).toBe(false);
    }
    expect(presetAssets.map((asset) => asset.key)).not.toContain("fonts");
    expect(presetValidator(settingsGroups, presetAssets).safeParse({ version: 2, themeId: "paper", fonts: null }).success).toBe(false);
  });
});
