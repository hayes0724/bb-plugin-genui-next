// What a font file and a face may be. The first four bytes decide the format;
// a structure check then refuses a truncated, padded or mislabelled file. The
// checks do not parse glyph tables: the browser is the font parser, and it
// receives bytes only from the plugin's own route.
//
// Shared by the server and the app bundle: no Node imports.
import { z } from "zod";

export const FONT_FORMATS = ["woff2", "woff", "ttf", "otf"] as const;
export type FontFormat = (typeof FONT_FORMATS)[number];

export const FONT_MIME: Readonly<Record<FontFormat, string>> = {
  woff2: "font/woff2",
  woff: "font/woff",
  ttf: "font/ttf",
  otf: "font/otf",
};

export const MAX_FONT_FILE_BYTES = 8 * 1024 * 1024;
/** Unique files in the library. */
export const MAX_FONT_FILES = 24;
/** Faces in the library: bounds the table whatever adds them. */
export const MAX_FONT_FACES = 256;
export const MAX_FAMILY_LENGTH = 120;
/** The bytes `sniffFontFormat` needs. */
export const FONT_SNIFF_BYTES = 4;

export const FONT_ACCEPT = "font/woff2,font/woff,font/ttf,font/otf;q=0.9,*/*;q=0.1";
export const UNSUPPORTED_FONT_MESSAGE = "That file isn't a supported font. GenUI Next accepts WOFF2, WOFF, TTF and OTF.";

const SIGNATURES: ReadonlyArray<[number[], FontFormat]> = [
  [[0x77, 0x4f, 0x46, 0x32], "woff2"], // wOF2
  [[0x77, 0x4f, 0x46, 0x46], "woff"], // wOFF
  [[0x00, 0x01, 0x00, 0x00], "ttf"],
  [[0x74, 0x72, 0x75, 0x65], "ttf"], // true: Apple TrueType
  [[0x4f, 0x54, 0x54, 0x4f], "otf"], // OTTO
];

/** The format the first four bytes name, or null. Collections (`ttcf`) are not accepted. */
export function sniffFontFormat(head: Uint8Array): FontFormat | null {
  if (head.length < FONT_SNIFF_BYTES) return null;
  for (const [signature, format] of SIGNATURES) {
    if (signature.every((byte, index) => head[index] === byte)) return format;
  }
  return null;
}

export type FontCheck =
  | { ok: true; format: FontFormat; mime: string }
  | { ok: false; code: "too_large" | "unsupported_type"; message: string };

const refuse = (message: string): FontCheck => ({ ok: false, code: "unsupported_type", message });

/** Checks a whole file: size, signature, then the format's structure. */
export function checkFontFile(bytes: Uint8Array): FontCheck {
  if (bytes.length === 0) return refuse("The font file is empty.");
  if (bytes.length > MAX_FONT_FILE_BYTES) {
    return { ok: false, code: "too_large", message: `The font file is larger than the ${MAX_FONT_FILE_BYTES / (1024 * 1024)} MB limit.` };
  }
  const format = sniffFontFormat(bytes);
  if (format === null) return refuse(UNSUPPORTED_FONT_MESSAGE);
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (format === "woff2" || format === "woff") {
    const header = format === "woff2" ? 48 : 44;
    if (bytes.length < header) return refuse(`The ${format.toUpperCase()} file is shorter than its header.`);
    if (view.getUint32(8) !== bytes.length) return refuse(`The ${format.toUpperCase()} file's length does not match its size.`);
    if (view.getUint16(12) === 0) return refuse(`The ${format.toUpperCase()} file has no tables.`);
  } else {
    if (bytes.length < 12) return refuse("The font file is shorter than its header.");
    const tables = view.getUint16(4);
    if (tables === 0) return refuse("The font file has no tables.");
    if (12 + 16 * tables > bytes.length) return refuse("The font file's table directory does not fit in it.");
  }
  return { ok: true, format, mime: FONT_MIME[format] };
}

// ---- Faces -------------------------------------------------------------------

const CONTROL = /[\u0000-\u001f\u007f-\u009f]/;
const FORBIDDEN = /["\\;{}<>]/;

/** Why a family name cannot be used, or null. It ends up quoted in CSS, as a label. */
export function familyError(family: string): string | null {
  if (family.trim() === "") return "The family name is empty.";
  if ([...family].length > MAX_FAMILY_LENGTH) return `The family name is longer than ${MAX_FAMILY_LENGTH} characters.`;
  if (CONTROL.test(family) || FORBIDDEN.test(family)) {
    return 'The family name has a character it cannot use: a control character, ", \\, ;, {, }, < or >.';
  }
  return null;
}

/**
 * `familyError`'s character rule as one pattern, for JSON Schema: no control
 * character and none of `"\;{}<>`, with at least one character that is not
 * blank. The length limit is `maxLength`, which JSON Schema counts in code
 * points, as familyError does.
 */
export const FAMILY_PATTERN = /^[^\u0000-\u001f\u007f-\u009f"\\;{}<>]*[^\s\u0000-\u001f\u007f-\u009f"\\;{}<>][^\u0000-\u001f\u007f-\u009f"\\;{}<>]*$/;

/** A family name as Zod checks it: exactly `familyError`. */
export const familySchema = z.string().refine((value) => familyError(value) === null, { message: "Not a usable family name." });

/** A family name as JSON Schema checks it: the same rule as `familySchema`. */
export const FAMILY_JSON = { type: "string", minLength: 1, maxLength: MAX_FAMILY_LENGTH, pattern: FAMILY_PATTERN.source } as const;

/**
 * The CSS generic family keywords. A role naming one is written unquoted, so
 * the browser picks its own font of that kind; every other name is quoted as
 * a family. Keywords match without ASCII case, as CSS matches them.
 */
export const CSS_GENERIC_FAMILIES = [
  "serif",
  "sans-serif",
  "monospace",
  "cursive",
  "fantasy",
  "system-ui",
  "ui-serif",
  "ui-sans-serif",
  "ui-monospace",
  "ui-rounded",
  "math",
  "emoji",
  "fangsong",
] as const;

/** The generic keyword `family` names, or null for a family name. */
export function genericFamily(family: string): (typeof CSS_GENERIC_FAMILIES)[number] | null {
  const lower = family.replace(/[A-Z]/g, (letter) => letter.toLowerCase());
  return CSS_GENERIC_FAMILIES.find((keyword) => keyword === lower) ?? null;
}

export const FONT_STYLES = ["normal", "italic"] as const;
export type FontStyle = (typeof FONT_STYLES)[number];

const WEIGHT = /^\s*(\d{1,4})(?:\s+(\d{1,4}))?\s*$/;
const inRange = (value: number) => Number.isInteger(value) && value >= 1 && value <= 1000;

/**
 * A weight as stored: one whole number 1–1000 ("400"), or a variable range
 * "min max" with min < max. Numbers and strings both read; anything else is
 * null.
 */
export function canonicalWeight(weight: unknown): string | null {
  if (typeof weight === "number") return inRange(weight) ? String(weight) : null;
  if (typeof weight !== "string") return null;
  const match = WEIGHT.exec(weight);
  if (match === null) return null;
  const low = Number(match[1]);
  if (!inRange(low)) return null;
  if (match[2] === undefined) return String(low);
  const high = Number(match[2]);
  return inRange(high) && low < high ? `${low} ${high}` : null;
}
