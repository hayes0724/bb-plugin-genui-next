// @vitest-environment node
//
// Numbers as the Slider and Metric show and read them: one locale formatter
// (latn digits, ordinary grouping, trailing zeros trimmed, 15 significant
// digits for fractions, safe integers in full), its inverse for typed
// entry, and the one snap rule the range, its keys and typed entry share.
import { describe, expect, it } from "vitest";
import { decimalsOf, formatNumber, parseNumber, snapToStep } from "./numbers";

const NBSP = "\u00a0";
const NNBSP = "\u202f";

describe("formatNumber", () => {
  it.each<[number, string, string | undefined, string]>([
    [1234.5, "en-US", undefined, "1,234.5"],
    [0.125, "en-US", undefined, "0.125"],
    [0.1 + 0.2, "en-US", undefined, "0.3"],
    [80, "en-US", "%", "80%"],
    [80, "de-DE", "%", `80${NBSP}%`],
    [12.5, "tr-TR", "%", "%12,5"],
    [Number.MAX_SAFE_INTEGER, "en-US", "%", "9,007,199,254,740,991%"],
    [125, "en-US", "ms", `125${NBSP}ms`],
    [Number.MAX_SAFE_INTEGER, "en-US", undefined, "9,007,199,254,740,991"],
    [1234.5, "de-DE", undefined, "1.234,5"],
    [-2.5, "en-US", undefined, "-2.5"],
    [40, "en-US", undefined, "40"],
    [1 / 3, "en-US", undefined, "0.333333333333333"],
    [1234567, "en-IN", undefined, "12,34,567"],
    [1234.5, "ar-EG", undefined, "1,234.5"],
  ])("formats %s in %s with unit %s as %s", (value, locale, unit, expected) => {
    expect(formatNumber(value, locale, unit)).toBe(expected);
  });

  it.each([Infinity, -Infinity, NaN])("shows %s as a dash, with no unit", (value) => {
    expect(formatNumber(value, "en-US", "%")).toBe("—");
  });

  it("falls back to the default locale for one it cannot use", () => {
    expect(formatNumber(1234.5, "not a locale!")).toBe(formatNumber(1234.5, undefined));
  });
});

describe("parseNumber", () => {
  it.each<[string, string, number | null]>([
    ["de-DE", "1.234,5", 1234.5],
    ["de-DE", "1234,5", 1234.5],
    ["de-DE", "0,5", 0.5],
    ["de-DE", "1,2,3", null],
    ["de-DE", "12.34", null],
    ["de-DE", "1.2345", null],
    ["en-US", "1,234.5", 1234.5],
    ["en-US", "1234.5", 1234.5],
    ["en-US", " 40 ", 40],
    ["en-US", "-2.5", -2.5],
    ["en-US", "\u22122.5", -2.5],
    ["en-US", ".5", 0.5],
    ["en-US", "5.", 5],
    ["en-US", "12,34", null],
    ["en-US", "1,234,5", null],
    ["en-US", "", null],
    ["en-US", "-", null],
    ["en-US", ".", null],
    ["en-US", "1e3", null],
    ["en-US", "0x10", null],
    ["en-US", "Infinity", null],
    ["en-US", "1.2.3", null],
    ["en-US", "--1", null],
    ["en-US", "+1", null],
    ["en-US", "١٢", null],
    ["fr-FR", `1${NNBSP}234,5`, 1234.5],
    ["fr-FR", `1${NBSP}234,5`, 1234.5],
    ["fr-FR", "1 234,5", 1234.5],
    ["fr-FR", "12 34,5", null],
    ["en-IN", "12,34,567", 1234567],
    ["en-IN", "1,234,567", null],
    ["en-IN", "1234567", 1234567],
  ])("in %s reads %j as %s", (locale, text, expected) => {
    expect(parseNumber(text, locale)).toBe(expected);
  });

  it("reads back what it formats", () => {
    for (const locale of ["en-US", "de-DE", "fr-FR", "en-IN", "de-CH", "ar-EG"]) {
      for (const value of [0, 1, -1, 0.5, 1234.5, -98765.4321, 1234567.25, Number.MAX_SAFE_INTEGER]) {
        expect(parseNumber(formatNumber(value, locale), locale), `${value} in ${locale}`).toBe(value);
      }
    }
  });
});

describe("decimalsOf", () => {
  it.each<[number, number]>([
    [0, 0],
    [5, 0],
    [0.1, 1],
    [0.25, 2],
    [-1.125, 3],
    [1e-7, 7],
    [1.5e-7, 8],
    [1e21, 0],
  ])("counts the decimals of %s as %s", (value, decimals) => {
    expect(decimalsOf(value)).toBe(decimals);
  });
});

describe("snapToStep", () => {
  it.each<[number, number, number, number, boolean]>([
    [0.3, 0, 0.1, 0.3, true],
    [0.1 + 0.2, 0, 0.1, 0.3, true],
    [0.36, 0, 0.1, 0.4, false],
    [0.6, 0.1, 0.25, 0.6, true],
    [0.5, 0.1, 0.25, 0.6, false],
    [45, 0, 5, 45, true],
    [47, 0, 5, 45, false],
    [-3, -10, 1, -3, true],
  ])("snaps %s from %s by %s to %s (on step: %s)", (value, min, step, snapped, onStep) => {
    expect(snapToStep(value, min, step)).toEqual({ value: snapped, onStep });
  });
});
