// The fence scanner's input generator: seeded, with no dependency. Shared by
// the scanner's property test and the agent checker's parity test. Not part
// of any bundle.

/** mulberry32: a small seeded generator. */
export function rng(seed: number) {
  let a = seed >>> 0;
  const next = () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const int = (n: number) => Math.floor(next() * n);
  const pick = <T>(items: readonly T[]): T => items[int(items.length)]!;
  return { next, int, pick, chance: (p: number) => next() < p };
}
export type Rng = ReturnType<typeof rng>;

const NAMES = ["a", "b", "c", "root", "x1", "_y", "items", "true", "null", "$a", "A", "Query"];
const TYPES = ["CoreStackV1", "CoreTextV1", "CoreCardV1", "Unknown", "Query", "Run", "@Each", "$Foo"];
const KEYS = ["k", "title", '"str key"', "'sq'", "Type", "true", "$k"];
const NUMBERS = ["1", "-2", "3.5", "1e3", "-0", "01", "-", ".5", "1.", "2E-4", "1x"];
const STRING_BITS = ["x", "#", "//", "```", "'", '\\"', "\\\\", "\\n", "\\u0041", "\\q", "\n", "\r\n", "\u2028", "$", "@", "x = y(", "]]>openui:content", "/*", "*/", "é"];
const LINE_BITS = ["", "  ", "\t", "// note", "# note", "/* note */", "```", "```openui-lang", "]]>openui:content", ")", "]", "}", "\r"];

function stringLiteral(r: Rng): string {
  const quote = r.chance(0.3) ? "'" : '"';
  let body = "";
  for (let i = r.int(4); i > 0; i--) body += r.pick(STRING_BITS);
  return quote + body.replaceAll(quote === "'" ? "\\\"" : "'", quote === "'" ? '"' : "\\'") + (r.chance(0.95) ? quote : "");
}

function value(r: Rng, depth: number): string {
  const roll = r.int(depth > 3 ? 4 : 8);
  switch (roll) {
    case 0:
      return r.pick(NAMES);
    case 1:
      return r.pick(NUMBERS);
    case 2:
      return stringLiteral(r);
    case 3:
      return r.pick(["true", "false", "null", "a.b", "a ? b : c", "missing"]);
    case 4:
    case 5: {
      const args = Array.from({ length: r.int(4) }, () => value(r, depth + 1));
      return `${r.pick(TYPES)}(${args.join(r.pick([", ", ",", " ,\n  "]))}${r.chance(0.1) ? "," : ""})${r.chance(0.05) ? ")" : ""}`;
    }
    case 6: {
      const items = Array.from({ length: r.int(4) }, () => value(r, depth + 1));
      return `[${items.join(r.pick([", ", "\n", ",\n"]))}${r.chance(0.05) ? "" : "]"}`;
    }
    default: {
      const entries = Array.from({ length: r.int(3) }, () => `${r.pick(KEYS)}: ${value(r, depth + 1)}`);
      return `{${entries.join(", ")}}`;
    }
  }
}

/** A doubling chain, with calls or bare arrays, its bottom defined or not. */
function chain(r: Rng): string[] {
  const levels = 2 + r.int(11);
  const rows = r.chance(0.5) ? [] : [`a0 = ${r.pick(['CoreTextV1("x")', "CoreStackV1([missing])", "[]", "1"])}`];
  for (let i = 1; i < levels; i++) {
    const pair = `[a${i - 1}, a${i - 1}]`;
    rows.push(`a${i} = ${r.chance(0.7) ? `CoreStackV1(${pair})` : pair}`);
  }
  rows.push(`root = CoreStackV1([a${levels - 1}])`);
  return rows;
}

/** A tricky fence program: mostly near-valid, often broken in the ways a scanner must catch. */
export function program(r: Rng): string {
  const rows: string[] = r.chance(0.2) ? chain(r) : [];
  for (let i = r.int(6); i > 0; i--) rows.push(`${r.pick(NAMES)}${r.pick([" = ", "=", " =", " = \n"])}${value(r, 0)}`);
  if (r.chance(0.5) && !rows.some((row) => row.startsWith("root"))) rows.unshift(`root = ${value(r, 0)}`);
  // Decorate lines: indentation, trailing comments, stray lines, fences.
  const decorated = rows.flatMap((row) => {
    const out: string[] = [];
    if (r.chance(0.1)) out.push(r.pick(LINE_BITS));
    out.push((r.chance(0.1) ? r.pick(["  ", "\t"]) : "") + row + (r.chance(0.1) ? r.pick([" // c", " # c", "//c", " /* c */"]) : ""));
    return out;
  });
  if (r.chance(0.1)) {
    const at = r.int(decorated.length + 1);
    decorated.splice(at, 0, "```");
    decorated.push(r.pick(["```", "a0 = []", ""]));
  }
  let text = decorated.join(r.chance(0.15) ? "\r\n" : "\n");
  if (r.chance(0.2)) text += "\n";
  // Point mutations.
  for (let i = r.chance(0.3) ? r.int(3) + 1 : 0; i > 0 && text.length > 0; i--) {
    const at = r.int(text.length);
    text = r.chance(0.5) ? text.slice(0, at) + r.pick(["(", ")", "]", "[", '"', "'", "\n", "`", "$", "#", "/", "\r", " "]) + text.slice(at) : text.slice(0, at) + text.slice(at + 1);
  }
  return text;
}
