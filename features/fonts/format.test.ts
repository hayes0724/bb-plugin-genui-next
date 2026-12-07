// Font file checks: the signature decides the format, then a structure check
// catches a truncated, padded or mislabelled file. Also the family name rule,
// the canonical weight, and the alias each face is declared under.
import { describe, expect, it } from "vitest";
import { z } from "zod";
import {
  FAMILY_JSON,
  FONT_MIME,
  MAX_FONT_FILE_BYTES,
  canonicalWeight,
  checkFontFile,
  familyError,
  familySchema,
  sniffFontFormat,
} from "./format";
import { otf, ttf, ttfTrue, woff, woff2 } from "./test-helpers";

const ascii = (text: string, size = 64) => Buffer.from(text.padEnd(size), "latin1");

describe("sniffFontFormat", () => {
  it.each([
    ["wOF2", "woff2"],
    ["wOFF", "woff"],
    ["\u0000\u0001\u0000\u0000", "ttf"],
    ["true", "ttf"],
    ["OTTO", "otf"],
    ["ttcf", null],
    ["<!do", null],
    ["\u0089PNG", null],
  ])("%j → %s", (head, format) => {
    expect(sniffFontFormat(Buffer.from(head, "latin1"))).toBe(format);
  });

  it("needs four bytes", () => {
    expect(sniffFontFormat(Buffer.from("wOF", "latin1"))).toBeNull();
  });
});

describe("checkFontFile", () => {
  it.each([
    ["woff2", woff2()],
    ["woff", woff()],
    ["ttf", ttf()],
    ["ttf", ttfTrue()],
    ["otf", otf()],
  ])("accepts a %s file", (format, bytes) => {
    expect(checkFontFile(bytes)).toEqual({ ok: true, format, mime: FONT_MIME[format as keyof typeof FONT_MIME] });
  });

  it("maps each format to its type", () => {
    expect(FONT_MIME).toEqual({ woff2: "font/woff2", woff: "font/woff", ttf: "font/ttf", otf: "font/otf" });
  });

  const lengthOff = (bytes: Buffer, delta: number) => {
    const copy = Buffer.from(bytes);
    copy.writeUInt32BE(copy.length + delta, 8);
    return copy;
  };

  it.each([
    ["an empty file", Buffer.alloc(0)],
    ["a file over 8 MiB", (() => {
      const big = woff2(MAX_FONT_FILE_BYTES + 1);
      return big;
    })()],
    ["a WOFF2 whose length is not the file size", lengthOff(woff2(), 1)],
    ["a WOFF whose length is not the file size", lengthOff(woff(), -1)],
    ["a WOFF2 with no tables", woff2(400, 0, 0)],
    ["a WOFF shorter than its header", woff().subarray(0, 40)],
    ["a WOFF2 shorter than its header", woff2().subarray(0, 44)],
    ["a TTF with no tables", ttf(400, 0, 0)],
    ["a TTF whose table directory does not fit", ttf(400, 0, 4).subarray(0, 12 + 16 * 4 - 1)],
    ["an OTF shorter than its header", otf().subarray(0, 10)],
    ["a font collection", ascii("ttcf")],
    ["an HTML page", ascii("<!doctype html><title>no</title>")],
    ["a PNG", Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(56)])],
  ])("refuses %s", (_label, bytes) => {
    const result = checkFontFile(bytes);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.message.length).toBeGreaterThan(0);
  });

  it("names the size cap and the accepted formats in its refusals", () => {
    expect(checkFontFile(woff2(MAX_FONT_FILE_BYTES + 1))).toMatchObject({ ok: false, code: "too_large", message: expect.stringContaining("8 MB") });
    expect(checkFontFile(ascii("<html>"))).toMatchObject({
      ok: false,
      code: "unsupported_type",
      message: expect.stringContaining("WOFF2, WOFF, TTF and OTF"),
    });
  });
});

describe("faces", () => {
  it.each([
    ["Inter", null],
    ["JetBrains Mono", null],
    ["Söhne Breit", null],
    ["x".repeat(120), null],
    ["", "empty"],
    ["   ", "empty"],
    ["x".repeat(121), "long"],
    ['Evil", serif', "character"],
    ["a\\b", "character"],
    ["a;b", "character"],
    ["a{b", "character"],
    ["a}b", "character"],
    ["a<b", "character"],
    ["a>b", "character"],
    ["a\nb", "character"],
    ["a\u0000b", "character"],
    ["a\u007fb", "character"],
  ])("family %j: %s", (family, problem) => {
    const error = familyError(family);
    if (problem === null) expect(error).toBeNull();
    else expect(error).toMatch(problem === "empty" ? /empty/i : problem === "long" ? /120/ : /character/i);
  });

  it.each([
    [400, "400"],
    [1, "1"],
    [1000, "1000"],
    ["100 900", "100 900"],
    ["  200   800 ", "200 800"],
    [0, null],
    [1001, null],
    [450.5, null],
    ["400", "400"],
    ["900 100", null],
    ["400 400", null],
    ["100 1001", null],
    ["bold", null],
  ])("weight %j → %j", (weight, canonical) => {
    expect(canonicalWeight(weight)).toBe(canonical);
  });

  it("states familyError once more for JSON Schema: FAMILY_JSON and familySchema accept exactly the same names", () => {
    const fromJson = z.fromJSONSchema(FAMILY_JSON as never);
    const backslash = String.fromCharCode(92);
    const names = [
      "Inter",
      " Inter ",
      "Noto Sans 日本語",
      "x".repeat(120),
      "😀".repeat(120),
      "",
      "   ",
      "x".repeat(121),
      "😀".repeat(121),
      ...['"', backslash, ";", "{", "}", "<", ">", "\n", "\u0000", "\u007f", "\u0085"].map((c) => `A${c}B`),
    ];
    for (const name of names) {
      const expected = familyError(name) === null;
      expect([familySchema.safeParse(name).success, fromJson.safeParse(name).success], JSON.stringify(name)).toEqual([expected, expected]);
    }
    expect(names.filter((name) => familyError(name) === null)).toEqual(["Inter", " Inter ", "Noto Sans 日本語", "x".repeat(120), "😀".repeat(120)]);
  });
});
