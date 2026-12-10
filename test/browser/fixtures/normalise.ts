// The normaliser for captured BB DOM regions: it turns a capture's raw outerHTML into fixtures that
// can be committed. Ids, times, paths and the machine's names become stable placeholders; anything
// else that looks private refuses, naming the region and where in it. Pure: no files, no clock.
//
// Its refusal patterns follow the CLI capture's normaliser on the runner side (credential prefixes,
// long mixed-case or hex runs, a digest kept only under its own name), so the two can be compared.
import { JSDOM } from "jsdom";

/** What the capture knows about the machine it ran on. Never committed. */
export interface CaptureContext {
  /** The run's root directory, its home inside it, and the host's own home (or null). */
  runRoot: string;
  home: string;
  hostHome: string | null;
  hostName: string;
  userName: string;
  /** The instance's origin, e.g. http://127.0.0.1:<port>. */
  origin: string;
  /** When the capture ran, as an ISO instant. Times in the capture are moved as if it ran at FIXED_INSTANT. */
  capturedAt: string;
}

/** The instant every capture is moved to: times keep their distance from the capture's own. */
export const FIXED_INSTANT = "2026-01-01T09:00:00.000Z";
export const ORIGIN = "http://bb.test";

// ---- Ids ----------------------------------------------------------------------------------------
/** Id prefixes BB 0.51 uses, each replaced by <prefix>_0001, ... An id-like value of another prefix refuses. */
const ID_PREFIXES = ["thr", "proj", "env", "host", "term", "evt", "msg", "turn", "req", "run", "att", "item", "tool", "sess"];
// A prefix, an underscore and 10 characters of BB's id alphabet; a longer body counts when it has a
// digit. A field or a word after a prefix (run_requests, turn_started) is no id.
const BODY = String.raw`(?:[23456789abcdefghijkmnpqrstuvwxyz]{10}|(?=[a-z0-9]*[0-9])[0-9a-z]{8,64})`;
const ID = new RegExp(String.raw`\b(${ID_PREFIXES.join("|")})_${BODY}\b`, "g");
const ID_LIKE = new RegExp(String.raw`\b([a-z]{2,10})_${BODY}\b`, "g");
const UUID = /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/g;
// The editor's suggestion decorations (the "@" menu's): id_ and a random 32-bit number.
const DECORATION_ID = /\bid_[0-9]{1,10}\b/g;
// React 19.2's client useId: _r_<base 32>_, also inside Radix's radix-_r_<n>_.
const REACT_ID = /_r_[0-9a-v]+_/g;

// ---- Times --------------------------------------------------------------------------------------
const DAY = 86_400_000;
const ISO_INSTANT = /(?<![\w-])(\d{4}-\d{2}-\d{2})T(\d{2}):(\d{2})(?::(\d{2})(\.\d{1,9})?)?(Z|[+-]\d{2}:\d{2})?(?![\w:])/g;
const ISO_DATE = /(?<![\w-])(\d{4})-(\d{2})-(\d{2})(?![\w-]|T\d)/g;
const TIME_OF_DAY = /^(\d{2}):(\d{2})(?::(\d{2}))?$/;
const MONTHS = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];
const WEEKDAYS = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];
const names = (list: string[]) => [...list, ...list.map((name) => name.slice(0, 3))].join("|");
// en-US as the capture's browser writes it: "[Tuesday, ]December 8[, 2026][ at |, ]8:30[:15] PM", or a
// time alone. Newer ICU puts a narrow no-break space before AM/PM; the separator is kept as found.
const EN_US = new RegExp(
  String.raw`\b(?:(${names(WEEKDAYS)}), )?(${names(MONTHS)}) (\d{1,2})(?:, (\d{4}))?(?:( at |, )(\d{1,2}):(\d{2})(?::(\d{2}))?([  ])(AM|PM))?\b` +
    // A time alone; one after a numeric date has moved with it (EN_US_NUMERIC).
    String.raw`|(?<!\d{1,2}\/\d{1,2}\/\d{4}, )(?<![:\d])\b(\d{1,2}):(\d{2})(?::(\d{2}))?([  ])(AM|PM)\b`,
  "g",
);
// en-US numeric, a <time>'s default title: "12/8/2026[, 7:28[:30] PM]". Its time moves with its date.
const EN_US_NUMERIC = /\b(\d{1,2})\/(\d{1,2})\/(\d{4})(?:, (\d{1,2}):(\d{2})(?::(\d{2}))?([ \u202f])(AM|PM))?\b/g;
const RELATIVE_SHORT = /^(\s*)\d+(s|m|h|d|w|mo|y)(\s*)$/;
const RELATIVE_LONG = /^(\s*)\d+ (second|minute|hour|day|week|month|year)s? ago(\s*)$/;

// ---- Refusals -----------------------------------------------------------------------------------
const CREDENTIALS = [
  /\bsk-[A-Za-z0-9_-]{16,}/, /\bgh[pousr]_[A-Za-z0-9]{20,}/, /\bxox[abprs]-[A-Za-z0-9-]{10,}/, /\bAKIA[0-9A-Z]{16}\b/,
  /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]*/, /\bBearer\s+[A-Za-z0-9._~+/-]{8,}/,
];
// A long run of upper and lower case letters and digits (base64), or of lowercase hex (an API key is
// often hex); a 40-hex git commit as a whole path segment is the one hex run that stays.
const LONG_RUN = /[A-Za-z0-9+/_-]{32,}={0,2}/g;
const mixed = (run: string) => /[a-z]/.test(run) && /[A-Z]/.test(run) && /[0-9]/.test(run);
const HEX_RUN = /[0-9a-f]{32,}/g;
const commitSegment = (text: string, at: number, length: number) => length === 40 && text[at - 1] === "/" && (at + length === text.length || text[at + length] === "/");
// A data: URL's payload (an image of BB's, whose rights aren't ours to commit, and kilobytes of it in
// every mask-image): it ends at its url()'s closing quote and bracket, JSON-escaped or not, or at the
// value's end. Its media type and parameters stay, so a probe still sees a data: image of that type.
const DATA_URL = /(data:[\w.+-]+\/[\w.+-]+(?:;[\w.+=-]+)*,).*?(?=\\?["']\)|\)|$)/g;

/** An attribute that holds a digest, by its exact name (data- aside). */
const DIGEST_ATTRIBUTES = new Set(["sha", "sha1", "sha256", "sha384", "sha512", "hash", "digest", "integrity", "commit", "revision", "checksum", "etag"]);
const IPV4 = /(?<![\d.])(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})(?![\d.])/g;
// An IPv6 address, full or compressed; one with neither a hex letter nor "::" is a time of day.
const IPV6 = /(?<![\w:])(?:[0-9a-f]{1,4}:){2,7}[0-9a-f]{1,4}(?![\w:])|(?<![\w:])(?:[0-9a-f]{1,4}:){1,6}:(?:[0-9a-f]{1,4}:){0,5}[0-9a-f]{1,4}(?![\w:])/gi;
const EMAIL = /[A-Za-z0-9._%+-]+@[A-Za-z][A-Za-z0-9-]*(?:\.[A-Za-z0-9-]+)+/;
const NAME_AT = /(?<![\w.@-])[A-Za-z0-9._-]+@[A-Za-z][A-Za-z0-9-]*(?![\w.@-])/g;
const ZONE = /\b(?:Africa|America|Antarctica|Arctic|Asia|Atlantic|Australia|Europe|Indian|Pacific|Etc|US|Canada|Brazil|Mexico|Chile)\/[A-Za-z][A-Za-z0-9_+-]*(?:\/[A-Za-z_-]+)?/g;

// ---- Noise --------------------------------------------------------------------------------------
const TRANSLATE = /\b(translate(?:X|Y|Z|3d)?)\(([^)]*)\)/g;
const LAYOUT_LENGTH = /(^|;\s*)(height|min-height|max-height|top)(\s*:\s*)-?[\d.]+px/g;

const escape = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const pad = (n: number, width = 2) => String(n).padStart(width, "0");

class Refusal extends Error {}

/**
 * Normalises captured regions, given as [name, outerHTML] in capture order, for committing. Ids are
 * numbered by first appearance across all of them, so one id is the same placeholder in every region.
 * Returns the regions in the same order. Throws, naming the region and the place, on anything that
 * looks private and has no placeholder.
 */
export function normaliseRegions(regions: ReadonlyArray<readonly [string, string]>, ctx: CaptureContext): Array<[string, string]> {
  const normaliser = createNormaliser(ctx);
  return regions.map(([region, html]) => [region, normaliser.region(region, html)]);
}

/**
 * One capture's normaliser, its id numbering shared by every call: `region` normalises a region's
 * outerHTML, `value` one string that goes with it (its route, an <html> attribute), named by `where`.
 */
export function createNormaliser(ctx: CaptureContext): { region: (name: string, html: string) => string; value: (where: string, text: string, attribute?: string) => string } {
  const { document } = new JSDOM("").window;
  const ids = new Map<string, string>();
  const counts = new Map<string, number>();
  const idFor = (prefix: string, whole: string) => {
    if (!ids.has(whole)) {
      counts.set(prefix, (counts.get(prefix) ?? 0) + 1);
      const n = counts.get(prefix)!;
      ids.set(whole, prefix === "uuid" ? `00000000-0000-4000-8000-${pad(n, 12)}` : prefix === "react" ? `_r_${(n - 1).toString(32)}_` : `${prefix}_${pad(n, 4)}`);
    }
    return ids.get(whole)!;
  };

  const captured = Date.parse(ctx.capturedAt);
  const fixed = Date.parse(FIXED_INSTANT);
  if (Number.isNaN(captured)) throw new Error(`normaliseRegions: capturedAt ${JSON.stringify(ctx.capturedAt)} is not an ISO instant`);
  const shift = fixed - captured;
  const dayShift = (Math.floor(fixed / DAY) - Math.floor(captured / DAY)) * DAY;
  const timeShift = (fixed % DAY) - (captured % DAY);
  const capturedYear = new Date(captured).getUTCFullYear();

  // The longest first, so a path inside another keeps its own name.
  const paths = ([[ctx.home, "<home>"], [ctx.runRoot, "<run>"], [ctx.hostHome, "<host-home>"]] as Array<[string | null, string]>)
    .filter((pair): pair is [string, string] => typeof pair[0] === "string" && pair[0] !== "")
    .sort(([a], [b]) => b.length - a.length);
  const authority = new URL(ctx.origin).host;
  const hostToken = new RegExp(String.raw`(?<![\w.-])${escape(ctx.hostName)}(?![\w-])`, "i");
  const userToken = new RegExp(String.raw`(?<![\w.-])${escape(ctx.userName)}(?![\w-])`);
  const prompt = new RegExp(String.raw`(?<![\w.-])${escape(ctx.userName)}@${escape(ctx.hostName)}(?=[:\s]|$)`, "gi");

  const shiftTimes = (value: string, { relative, timeOfDay }: { relative: boolean; timeOfDay: boolean }) => {
    let out = value.replace(ISO_INSTANT, (whole, date: string, hh: string, mm: string, ss: string | undefined, fraction: string | undefined, zone: string | undefined) => {
      if (zone !== undefined && zone !== "Z" && zone !== "+00:00" && zone !== "-00:00") throw new Refusal("a time zone other than UTC");
      const ms = fraction === undefined ? 0 : Number(fraction.slice(1, 4).padEnd(3, "0"));
      const at = Date.parse(`${date}T${hh}:${mm}:${ss ?? "00"}.${pad(ms, 3)}Z`);
      if (Number.isNaN(at)) return whole;
      const moved = new Date(at + shift).toISOString();
      const seconds = ss === undefined ? "" : `:${moved.slice(17, 19)}`;
      const frac = fraction === undefined ? "" : `.${moved.slice(20, 23).padEnd(fraction.length - 1, "0").slice(0, fraction.length - 1)}`;
      return `${moved.slice(0, 16)}${seconds}${frac}${zone ?? ""}`;
    });
    out = out.replace(ISO_DATE, (whole, y: string, m: string, d: string) => {
      const at = Date.UTC(Number(y), Number(m) - 1, Number(d));
      return Number.isNaN(at) ? whole : new Date(at + dayShift).toISOString().slice(0, 10);
    });
    out = out.replace(EN_US_NUMERIC, (whole, m: string, d: string, y: string, hh?: string, mm?: string, ss?: string, space?: string, ampm?: string) => {
      const time = hh === undefined ? 0 : ((Number(hh) % 12) + (ampm === "PM" ? 12 : 0)) * 3_600_000 + Number(mm) * 60_000 + Number(ss ?? 0) * 1000;
      const at = Date.UTC(Number(y), Number(m) - 1, Number(d)) + time + (hh === undefined ? dayShift : shift);
      if (Number.isNaN(at)) return whole;
      const moved = new Date(at);
      const date = `${moved.getUTCMonth() + 1}/${moved.getUTCDate()}/${moved.getUTCFullYear()}`;
      return hh === undefined ? date : `${date}, ${clock(((at % DAY) + DAY) % DAY, ss !== undefined, space!)}`;
    });
    out = out.replace(EN_US, (whole, ...g: Array<string | undefined>) => {
      const [weekday, month, day, year, sep, hh, mm, ss, space, ampm, thh, tmm, tss, tspace, tampm] = g as Array<string | undefined>;
      if (month === undefined) {
        const at = ((Number(thh) % 12) + (tampm === "PM" ? 12 : 0)) * 3_600_000 + Number(tmm) * 60_000 + Number(tss ?? 0) * 1000;
        return clock(((at + timeShift) % DAY + DAY) % DAY, tss !== undefined, tspace!);
      }
      const monthIndex = MONTHS.findIndex((name) => name.startsWith(month));
      const time = hh === undefined ? 0 : ((Number(hh) % 12) + (ampm === "PM" ? 12 : 0)) * 3_600_000 + Number(mm) * 60_000 + Number(ss ?? 0) * 1000;
      const at = Date.UTC(year === undefined ? capturedYear : Number(year), monthIndex, Number(day)) + time + (hh === undefined ? dayShift : shift);
      const moved = new Date(at);
      const long = month.length > 3 || month === "May";
      const monthName = long ? MONTHS[moved.getUTCMonth()] : MONTHS[moved.getUTCMonth()].slice(0, 3);
      let text = `${monthName} ${moved.getUTCDate()}`;
      if (weekday !== undefined) text = `${weekday.length > 3 ? WEEKDAYS[moved.getUTCDay()] : WEEKDAYS[moved.getUTCDay()].slice(0, 3)}, ${text}`;
      if (year !== undefined) text += `, ${moved.getUTCFullYear()}`;
      if (hh !== undefined) text += `${sep}${clock(at % DAY, ss !== undefined, space!)}`;
      return text;
    });
    if (timeOfDay) {
      out = out.replace(TIME_OF_DAY, (_whole, hh: string, mm: string, ss: string | undefined) => {
        const at = (((Number(hh) * 3_600_000 + Number(mm) * 60_000 + Number(ss ?? 0) * 1000 + timeShift) % DAY) + DAY) % DAY;
        const moved = new Date(at).toISOString();
        return ss === undefined ? moved.slice(11, 16) : moved.slice(11, 19);
      });
    }
    if (relative) {
      out = out
        .replace(RELATIVE_SHORT, (_whole, before: string, unit: string, after: string) => `${before}1${unit}${after}`)
        .replace(RELATIVE_LONG, (_whole, before: string, unit: string, after: string) => `${before}1 ${unit} ago${after}`);
    }
    return out;
  };

  const string = (value: string, opts: { attribute: string | null; inTerminal: boolean }) => {
    const isClass = opts.attribute === "class";
    let out = value;
    if (opts.attribute === "style") {
      out = out.replace(TRANSLATE, (_whole, fn: string, args: string) => `${fn}(${args.replace(/-?\d*\.?\d+/g, "0")})`).replace(LAYOUT_LENGTH, "$1$2$30px");
    }
    out = out.replace(DATA_URL, "$1<data>");
    for (const [from, to] of paths) out = out.split(from).join(to);
    out = out.split(ctx.origin).join(ORIGIN).split(authority).join(new URL(ORIGIN).host);

    if (CREDENTIALS.some((re) => re.test(out))) throw new Refusal("a credential-looking value");
    const digest = opts.attribute !== null && DIGEST_ATTRIBUTES.has(opts.attribute.replace(/^data-/, ""));
    if (!digest) {
      for (const run of out.match(LONG_RUN) ?? []) if (mixed(run)) throw new Refusal("a credential-looking value");
      for (const hex of out.matchAll(HEX_RUN)) if (!commitSegment(out, hex.index!, hex[0].length)) throw new Refusal("a credential-looking value");
    }

    if (!isClass) {
      const isInputValue = opts.attribute === "value" || opts.attribute === "min" || opts.attribute === "max";
      out = shiftTimes(out, { relative: opts.attribute === null, timeOfDay: isInputValue });
      out = out.replace(UUID, (whole) => idFor("uuid", whole)).replace(REACT_ID, (whole) => idFor("react", whole)).replace(DECORATION_ID, (whole) => idFor("id", whole));
      out = out.replace(ID, (whole, prefix: string) => idFor(prefix, whole));
      for (const [, prefix] of out.matchAll(ID_LIKE)) if (!ID_PREFIXES.includes(prefix)) throw new Refusal(`an id of an unknown prefix ${prefix}_`);
    }

    // The machine's names, in the places they are known to appear, as whole tokens.
    const trimmed = out.trim();
    if (trimmed.toLowerCase() === ctx.hostName.toLowerCase()) out = out.replace(trimmed, "host");
    else if (trimmed === ctx.userName) out = out.replace(trimmed, "user");
    out = out.replace(/(?:<home>|<run>|<host-home>|~)?(?:\/[^\s"'<>/]+)+\/?/g, (path) =>
      path.split("/").map((segment) => (segment.toLowerCase() === ctx.hostName.toLowerCase() ? "host" : segment === ctx.userName ? "user" : segment)).join("/"),
    );
    if (opts.inTerminal) out = out.replace(prompt, "user@host");
    if (hostToken.test(out)) throw new Refusal("the host name");
    if (userToken.test(out)) throw new Refusal("the user name");

    if (EMAIL.test(out)) throw new Refusal("an email address");
    for (const [whole] of out.matchAll(NAME_AT)) if (!(opts.inTerminal && whole === "user@host")) throw new Refusal("a name@host");
    for (const ip of out.matchAll(IPV4)) {
      if (ip.slice(1).every((part) => Number(part) <= 255) && ip[0] !== "127.0.0.1") throw new Refusal("an IP address");
    }
    for (const [ip] of out.matchAll(IPV6)) if (/[a-f]|::/i.test(ip) && ip !== "::1") throw new Refusal("an IP address");
    for (const [zone] of out.matchAll(ZONE)) if (zone !== "Etc/UTC") throw new Refusal("a time zone other than UTC");
    return out;
  };

  const walk = (element: Element, region: string, path: string) => {
    const where = (what: string) => `${region} ${path}${what}`;
    const inTerminal = element.closest(".xterm") !== null;
    if (element.namespaceURI === "http://www.w3.org/2000/svg" && element.localName === "path") element.removeAttribute("d");
    for (const attribute of [...element.attributes]) {
      try {
        element.setAttribute(attribute.name, string(attribute.value, { attribute: attribute.name, inTerminal }));
      } catch (error) {
        if (error instanceof Refusal) throw new Error(`normaliseRegions: ${where(` @${attribute.name}`)}: ${error.message}`);
        throw error;
      }
    }
    const tags = new Map<string, number>();
    for (const child of [...element.childNodes]) {
      if (child.nodeType === child.ELEMENT_NODE) {
        const tag = (child as Element).localName;
        const at = tags.get(tag) ?? 0;
        tags.set(tag, at + 1);
        walk(child as Element, region, `${path} > ${tag}[${at}]`);
      } else if (child.nodeType === child.TEXT_NODE || child.nodeType === child.COMMENT_NODE) {
        try {
          (child as CharacterData).data = string((child as CharacterData).data, { attribute: null, inTerminal });
        } catch (error) {
          if (error instanceof Refusal) throw new Error(`normaliseRegions: ${where(" (text)")}: ${error.message}`);
          throw error;
        }
      }
    }
  };

  return {
    region: (region, html) => {
      const template = document.createElement("template");
      template.innerHTML = html;
      const nodes = [...template.content.childNodes].filter((node) => !(node.nodeType === node.TEXT_NODE && node.textContent!.trim() === ""));
      if (nodes.length !== 1 || nodes[0].nodeType !== nodes[0].ELEMENT_NODE) {
        throw new Error(`normaliseRegions: ${region}: a region is one root element, not ${nodes.length} nodes`);
      }
      const root = nodes[0] as Element;
      walk(root, region, root.localName);
      return root.outerHTML;
    },
    value: (where, text, attribute) => {
      try {
        return string(text, { attribute: attribute ?? null, inTerminal: false });
      } catch (error) {
        if (error instanceof Refusal) throw new Error(`normaliseRegions: ${where}: ${error.message}`);
        throw error;
      }
    },
  };
}

/** A time of day in en-US's 12-hour form, as the capture's browser writes it. */
function clock(at: number, seconds: boolean, space: string): string {
  const date = new Date(at);
  const h = date.getUTCHours();
  const text = `${h % 12 === 0 ? 12 : h % 12}:${pad(date.getUTCMinutes())}${seconds ? `:${pad(date.getUTCSeconds())}` : ""}`;
  return `${text}${space}${h < 12 ? "AM" : "PM"}`;
}
