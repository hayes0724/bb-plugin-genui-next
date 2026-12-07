// Numbers as the interactive views show and read them. App side.
//
// - formatNumber: the locale's ordinary grouping, Latin digits, trailing
//   zeros trimmed; a safe integer in full, anything else to 15 significant
//   digits. `%` is percentage points, spaced the locale's way ("80%" in
//   English, "80 %" in German); any other unit follows a no-break space
//   ("125 ms"). Infinity and NaN show as "—".
// - parseNumber: the formatter's inverse, for typed entry. The locale's own
//   decimal separator; group separators only where the locale itself puts
//   them (the integer part is either bare digits or exactly the formatter's
//   grouping of them), any space-like separator for a space-like group.
//   Direction marks are ignored. No exponent, no plus sign, nothing but 0-9.
// - snapToStep: the one rule the range, its keys and typed entry share.
const DIGITS = /^[0-9]+$/;
const SPACE_LIKE = /[\u0020\u00a0\u202f]/g;
/** Direction marks some locales put around a sign (LRM, RLM, ALM): they never change the number. */
const DIRECTION_MARKS = /[\u200e\u200f\u061c]/g;

interface Formatters {
  integer: Intl.NumberFormat;
  fraction: Intl.NumberFormat;
  /** The same two, as percentage points. */
  integerPercent: Intl.NumberFormat;
  fractionPercent: Intl.NumberFormat;
  decimal: string;
  group: string;
  /** Signs a typed number may start with: the locale's own, "-" and U+2212. */
  minus: string[];
}

const cache = new Map<string, Formatters>();

function formattersFor(locale: string | undefined): Formatters {
  const id = locale ?? "";
  const cached = cache.get(id);
  if (cached !== undefined) return cached;
  let made: Formatters;
  try {
    made = make(locale);
  } catch {
    // Not a locale Intl can use: the default one.
    made = locale === undefined ? make(undefined, true) : formattersFor(undefined);
  }
  cache.set(id, made);
  return made;
}

function make(locale: string | undefined, plain = false): Formatters {
  const base = plain ? {} : { numberingSystem: "latn" };
  const integerOptions: Intl.NumberFormatOptions = { ...base, useGrouping: true, maximumFractionDigits: 0 };
  const fractionOptions: Intl.NumberFormatOptions = { ...base, useGrouping: true, maximumSignificantDigits: 15 };
  const percent: Intl.NumberFormatOptions = { style: "unit", unit: "percent" };
  const integer = new Intl.NumberFormat(locale, integerOptions);
  const fraction = new Intl.NumberFormat(locale, fractionOptions);
  const parts = fraction.formatToParts(1234567.5);
  return {
    integer,
    fraction,
    integerPercent: new Intl.NumberFormat(locale, { ...integerOptions, ...percent }),
    fractionPercent: new Intl.NumberFormat(locale, { ...fractionOptions, ...percent }),
    decimal: parts.find((p) => p.type === "decimal")?.value ?? ".",
    group: parts.find((p) => p.type === "group")?.value ?? ",",
    minus: [...new Set([integer.formatToParts(-1).find((p) => p.type === "minusSign")?.value ?? "-", "-", "\u2212"])],
  };
}

/** A number for display, with its unit; "—" for Infinity or NaN. */
export function formatNumber(value: number, locale: string | undefined, unit?: string): string {
  if (!Number.isFinite(value)) return "—";
  const f = formattersFor(locale);
  const whole = Number.isSafeInteger(value);
  if (unit === "%") return (whole ? f.integerPercent : f.fractionPercent).format(value);
  const text = (whole ? f.integer : f.fraction).format(value);
  return unit === undefined || unit === "" ? text : `${text}\u00a0${unit}`;
}

/** Typed text read in `locale`, or null when it is not a number written the locale's way. */
export function parseNumber(text: string, locale: string | undefined): number | null {
  const f = formattersFor(locale);
  let rest = text.replace(DIRECTION_MARKS, "").trim();
  let sign = "";
  const minus = f.minus.find((m) => rest.startsWith(m));
  if (minus !== undefined) {
    sign = "-";
    rest = rest.slice(minus.length);
  }
  const halves = rest.split(f.decimal);
  if (halves.length > 2) return null;
  const [whole, fraction = ""] = halves as [string, string?];
  if (whole === "" && fraction === "") return null;
  if (fraction !== "" && !DIGITS.test(fraction)) return null;
  let digits = whole;
  if (whole !== "" && !DIGITS.test(whole)) {
    const spaced = SPACE_LIKE.test(f.group);
    SPACE_LIKE.lastIndex = 0;
    const normal = spaced ? whole.replace(SPACE_LIKE, f.group) : whole;
    digits = normal.split(f.group).join("");
    if (!DIGITS.test(digits)) return null;
    const grouped = f.integer.format(BigInt(digits));
    if ((spaced ? grouped.replace(SPACE_LIKE, f.group) : grouped) !== normal) return null;
  }
  const value = Number(`${sign}${digits === "" ? "0" : digits}.${fraction === "" ? "0" : fraction}`);
  return Number.isFinite(value) ? value : null;
}

/** How many decimals `value` is written with, exponent form included. */
export function decimalsOf(value: number): number {
  if (!Number.isFinite(value)) return 0;
  const [mantissa, exponent] = Math.abs(value).toString().split("e") as [string, string?];
  const places = mantissa.split(".")[1]?.length ?? 0;
  return Math.max(0, places - Number(exponent ?? 0));
}

/**
 * `value` on the grid `min + n·step`: the nearest grid value, rounded to the
 * larger decimal count of min and step, and whether `value` already was on
 * it (within 1e-9 of a step).
 */
export function snapToStep(value: number, min: number, step: number): { value: number; onStep: boolean } {
  const n = Math.round((value - min) / step);
  const grid = min + n * step;
  const onStep = Math.abs(value - grid) <= 1e-9 * Math.max(1, Math.abs(step));
  const places = Math.min(100, Math.max(decimalsOf(min), decimalsOf(step)));
  return { value: Number(grid.toFixed(places)), onStep };
}

/** BB's UI locale when the page states one (`<html lang>`), else undefined: the browser's. */
export function pageLocale(): string | undefined {
  if (typeof document === "undefined") return undefined;
  const lang = document.documentElement.lang.trim();
  return lang === "" ? undefined : lang;
}
