// The fonts preset asset: a top-level `fonts` array of the families a theme
// declares. A family is either a system family (`{ family, system: true }`, no
// file) or `{ family, files }`, each file exactly one of `file` (inside the
// theme package) or `url`, with its weight and style. Null declares none.
//
// Not registered in `presetAssets` yet: theme sync registers it together with
// the fonts settings and the staging wiring, so a theme's `fonts` is never
// accepted and then ignored. Until then it is exercised through the contract
// helpers with an explicit asset list.
//
// The value is an array, so the envelope reads it strictly (objectKeys names
// an object value's keys; there are none at the top). The schema bounds the
// work a preset can ask for: at most 24 files in all, which the validator
// counts across families (JSON Schema cannot, so it caps each family's list
// only). The library's own limits (24 files, 256 faces) still apply when the
// files are promoted.
//
// Shared by the server and the app bundle: no Node or SDK runtime imports.
import { z } from "zod";
import type { AssetReference, PresetAsset } from "../contract/contract";
import { FONT_STYLES, MAX_FAMILY_LENGTH, MAX_FONT_FILES, canonicalWeight, familyError } from "./format";

/** `./` then one or more segments; none empty, `.` or `..`, and no backslashes. As the clip's. */
const PACKAGE_FILE = /^\.\/(?!\.\.?(?:\/|$))[^/\\]+(?:\/(?!\.\.?(?:\/|$))[^/\\]+)*$/;
/** http(s), a host, no whitespace. As the clip's. */
const FONT_URL = /^https?:\/\/[^\s/?#]+\S*$/;
const MAX_URL_LENGTH = 2048;
/** Families a preset may declare, and files per family. */
export const MAX_PRESET_FAMILIES = 24;
/** Characters familyError allows, with at least one that is not blank. */
const FAMILY = /^[^\u0000-\u001f\u007f-\u009f"\\;{}<>]*[^\s\u0000-\u001f\u007f-\u009f"\\;{}<>][^\u0000-\u001f\u007f-\u009f"\\;{}<>]*$/;
/** "min max", each 1–1000; that min < max is checked by the validator. */
const WEIGHT_RANGE = /^(?:[1-9]\d{0,2}|1000) (?:[1-9]\d{0,2}|1000)$/;

const family = z.string().refine((value) => familyError(value) === null, { message: "Not a usable family name." });
const weight = z.union([
  z.number().int().min(1).max(1000),
  z.string().regex(WEIGHT_RANGE).refine((value) => canonicalWeight(value) === value, { message: "The range must run from low to high." }),
]);
const style = z.enum(FONT_STYLES);
const fileFace = z.strictObject({ file: z.string().regex(PACKAGE_FILE), weight, style });
const urlFace = z.strictObject({ url: z.string().max(MAX_URL_LENGTH).regex(FONT_URL), weight, style });
const systemFamily = z.strictObject({ family, system: z.literal(true) });
const filesFamily = z.strictObject({ family, files: z.array(z.union([fileFace, urlFace])).min(1).max(MAX_FONT_FILES) });

/** Files across every family: the library holds at most MAX_FONT_FILES, so a preset may name no more. */
const totalFiles = (families: ReadonlyArray<object>) =>
  families.reduce((sum, family) => sum + ("files" in family && Array.isArray(family.files) ? family.files.length : 0), 0);

export type PresetFontFace = z.infer<typeof fileFace> | z.infer<typeof urlFace>;
export type PresetFontFamily = z.infer<typeof systemFamily> | z.infer<typeof filesFamily>;

const familyJson = { type: "string", minLength: 1, maxLength: MAX_FAMILY_LENGTH, pattern: FAMILY.source };
const faceJson = (source: "file" | "url") => ({
  type: "object",
  additionalProperties: false,
  required: [source, "weight", "style"],
  properties: {
    ...(source === "file"
      ? { file: { type: "string", pattern: PACKAGE_FILE.source } }
      : { url: { type: "string", maxLength: MAX_URL_LENGTH, pattern: FONT_URL.source } }),
    weight: {
      oneOf: [
        { type: "integer", minimum: 1, maximum: 1000 },
        { type: "string", pattern: WEIGHT_RANGE.source },
      ],
    },
    style: { enum: [...FONT_STYLES] },
  },
});

export const fontsAsset: PresetAsset = {
  key: "fonts",
  owner: "fonts",
  title: "Fonts",
  description:
    "The font families the theme declares: each a system family ({ family, system: true }) or { family, files }, each file exactly one of file (./-relative, inside the theme package) or url (http or https), with weight (1–1000, or a range such as \"100 900\") and style (normal or italic). WOFF2, WOFF, TTF or OTF, up to 8 MiB each, and at most 24 files across all families (the JSON Schema cannot count across families; the reader refuses more). Null declares none; omitted, it inherits.",
  schema: z.union([
    z.null(),
    z
      .array(z.union([systemFamily, filesFamily]))
      .min(1)
      .max(MAX_PRESET_FAMILIES)
      .refine((families) => totalFiles(families) <= MAX_FONT_FILES, {
        message: `A preset declares at most ${MAX_FONT_FILES} font files in all.`,
      }),
  ]),
  jsonSchema: {
    oneOf: [
      { type: "null" },
      {
        type: "array",
        minItems: 1,
        maxItems: MAX_PRESET_FAMILIES,
        items: {
          oneOf: [
            {
              type: "object",
              additionalProperties: false,
              required: ["family", "system"],
              properties: { family: familyJson, system: { const: true } },
            },
            {
              type: "object",
              additionalProperties: false,
              required: ["family", "files"],
              properties: {
                family: familyJson,
                files: { type: "array", minItems: 1, maxItems: MAX_FONT_FILES, items: { oneOf: [faceJson("file"), faceJson("url")] } },
              },
            },
          ],
        },
      },
    ],
  },
  objectKeys: [],
  references(value): AssetReference[] {
    if (!Array.isArray(value)) return [];
    return value.flatMap((entry: unknown, i) => {
      const files = (entry as { files?: unknown } | null)?.files;
      if (!Array.isArray(files)) return [];
      return files.flatMap((face: unknown, j): AssetReference[] => {
        const source = face as Partial<Record<"file" | "url", unknown>> | null;
        const id = `fonts/${i}/${j}`;
        if (typeof source?.file === "string") return [{ id, kind: "file", location: source.file }];
        if (typeof source?.url === "string") return [{ id, kind: "url", location: source.url }];
        return [];
      });
    });
  },
  example: [
    {
      family: "Round Trip Sans",
      files: [
        { file: "./fonts/round-trip-sans.woff2", weight: "100 900", style: "normal" },
        { url: "https://example.com/fonts/round-trip-sans-italic.woff2", weight: 400, style: "italic" },
      ],
    },
    { family: "Georgia", system: true },
  ],
  invalid: [
    [],
    [{ family: "Georgia" }],
    [{ family: "Georgia", system: false }],
    [{ family: "", system: true }],
    [{ family: 'A"B', system: true }],
    [{ family: "Sans", files: [] }],
    [{ family: "Sans", files: [{ file: "./a.woff2", weight: 0, style: "normal" }] }],
    [{ family: "Sans", files: [{ file: "./a.woff2", weight: "bold", style: "normal" }] }],
    [{ family: "Sans", files: [{ file: "./a.woff2", weight: 400, style: "oblique" }] }],
    [{ family: "Sans", files: [{ file: "./a.woff2", url: "https://example.com/a.woff2", weight: 400, style: "normal" }] }],
    [{ family: "Sans", files: [{ file: "./../a.woff2", weight: 400, style: "normal" }] }],
    [{ family: "Sans", files: [{ file: "/a.woff2", weight: 400, style: "normal" }] }],
    [{ family: "Sans", files: [{ url: "ftp://example.com/a.woff2", weight: 400, style: "normal" }] }],
    [{ family: "Sans", system: true, files: [{ file: "./a.woff2", weight: 400, style: "normal" }] }],
    { family: "Sans", system: true },
  ],
};
