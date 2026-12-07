// @vitest-environment node
//
// The fence scanner's table: what it refuses, and the exact normalized text
// it writes for what it accepts. Accepted rows are checked against
// lang-core's own statement split, so the parser sees exactly the counted
// statements.
import { createStreamingParser, split, tokenize } from "@openuidev/lang-core";
import { describe, expect, it } from "vitest";
import { FENCE_LIMITS, scanFence, type FenceScan } from "./fence-scan";
import { FENCE_TEST_SCHEMA } from "./fence-test-library";

const lines = (...rows: string[]) => rows.join("\n");

/** a0 = bottom; a_i = CoreStackV1([a_{i-1}, a_{i-1}]); root on top: 2^levels paths. */
function doublingChain(levels: number, bottom: string | null): string[] {
  const rows = bottom === null ? [] : [`a0 = ${bottom}`];
  for (let i = 1; i < levels; i++) rows.push(`a${i} = CoreStackV1([a${i - 1}, a${i - 1}])`);
  rows.push(`root = CoreStackV1([a${levels - 1}, a${levels - 1}])`);
  return rows;
}

const scan = (code: string, complete = true): FenceScan => scanFence(code, { complete });

/**
 * Refused, and fast: the best of three runs is under 50 ms. The best run
 * measures the scan, not a busy host's scheduling.
 */
function refusedQuickly(code: string) {
  let best = Infinity;
  for (let i = 0; i < 3; i++) {
    const started = performance.now();
    scanFence(code, { complete: true });
    best = Math.min(best, performance.now() - started);
  }
  expect(best).toBeLessThan(50);
  return refused(code);
}

function refused(code: string, complete = true) {
  const result = scan(code, complete);
  if (result.ok) throw new Error(`accepted: ${JSON.stringify(result.text)}`);
  return result.diagnostics[0]!;
}

/** Accepts, and lang-core splits the normalized text into exactly the scanner's statements. */
function accepted(code: string, complete = true) {
  const result = scan(code, complete);
  if (!result.ok) throw new Error(`refused: ${JSON.stringify(result.diagnostics)}`);
  const names = result.statements.map((s) => s.name);
  expect(split(tokenize(result.text)).map((s) => s.id)).toEqual(names);
  if (result.text !== "") expect(createStreamingParser(FENCE_TEST_SCHEMA).set(result.text, true).meta.statementCount).toBe(names.length);
  return result;
}

describe("the fence scanner refuses", () => {
  it.each([18, 30])("the review's fenced chain at %i levels, at the backtick", (levels) => {
    const code = lines("```openui-lang", ...doublingChain(levels, null), "```", "a0 = []");
    expect(refusedQuickly(code)).toMatchObject({ line: 1, column: 1, message: expect.stringContaining("backtick") });
  });

  it("the 30-level chain whose bottom is unresolved, by its count", () => {
    const diagnostic = refusedQuickly(lines(...doublingChain(30, "CoreStackV1([missing])")));
    expect(diagnostic.message).toMatch(/more than 400 components/);
  });

  it("the 30-level resolved chain, by its count", () => {
    expect(refusedQuickly(lines(...doublingChain(30, 'CoreTextV1("x")'))).message).toMatch(/more than 400 components/);
  });

  it("a doubling chain of arrays with no calls, by its value count", () => {
    const rows = ["a0 = 1"];
    for (let i = 1; i < 30; i++) rows.push(`a${i} = [a${i - 1}, a${i - 1}]`);
    expect(refusedQuickly(lines(...rows)).message).toMatch(/more than 4000 values/);
  });

  it.each([
    ["an extra closing bracket after a statement", lines("a = CoreStackV1([b])])", "b = 1"), { line: 1, column: 21 }, /"]" without its opening bracket/],
    ["a closing bracket on its own line", lines("a = 1", ")", "b = 2"), { line: 2, column: 1 }, /"\)" without its opening bracket/],
    ["a $-name as a statement", "$a = 1", { line: 1, column: 1 }, /"\$" is outside/],
    ["a $-name as a reference", "a = CoreTextV1($b)", { line: 1, column: 16 }, /"\$" is outside/],
    ["a line break in a double-quoted string", lines('a = CoreTextV1("one', 'two")'), { line: 1, column: 20 }, /line break inside a string/],
    ["a line break in a single-quoted string", lines("a = CoreTextV1('one", "two')"), { line: 1, column: 20 }, /line break inside a string/],
    ["a block comment", lines("/* note */", "a = 1"), { line: 1, column: 1 }, /block comments/],
    ["a lone carriage return", "a = 1\rb = 2", { line: 1, column: 6 }, /carriage return/],
    ["a name defined twice", lines("a = 1", "a = 2"), { line: 2, column: 1 }, /a is defined twice/],
    ["a component name that is not called", lines("a = CoreTextV1", "b = 1"), { line: 1, column: 5 }, /not called/],
    ["a dot", "a = b.c", { line: 1, column: 6 }, /"\." is outside/],
    ["a ternary", "a = b ? c : d", { line: 1, column: 7 }, /"\?" is outside/],
    ["a built-in call", "a = @Each(items, x)", { line: 1, column: 5 }, /"@" is outside/],
    ["a data query", 'a = Query("tool")', { line: 1, column: 5 }, /Query is not allowed/],
    ["an action", "a = Run(x)", { line: 1, column: 5 }, /Run is not allowed/],
    ["true as a statement name", "true = 1", { line: 1, column: 1 }, /true cannot be a statement name/],
    ["null as a statement name", "null = 1", { line: 1, column: 1 }, /null cannot be a statement name/],
    ["a self-reference", "a = CoreStackV1([a])", { line: 1, column: 18 }, /a refers to itself/],
    ["a two-statement cycle", lines("a = [b]", "b = [a]"), { line: 2, column: 6 }, /a is part of a reference cycle/],
    ["a statement continued on the next line at depth 0", lines("a =", "1"), { line: 1, column: 4 }, /a line break where a value should be/],
    ["a value after a value", "a = 1 2", { line: 1, column: 7 }, /"2" after the end of the statement/],
    ["a non-ASCII name", "café = 1", { line: 1, column: 4 }, /"é" is outside/],
    ["a number with a leading zero", "a = 007", { line: 1, column: 5 }, /a number run together with other characters/],
  ])("%s", (_label, code, where, message) => {
    const diagnostic = refused(code);
    expect(diagnostic).toMatchObject(where);
    expect(diagnostic.message).toMatch(message);
  });

  it("values nested 65 deep, as soon as the scanner reaches them", () => {
    // 64 brackets put the 1 (column 69) at depth 65: the parse-time guard
    // refuses it there, before the count over the statement would.
    const diagnostic = refused(`a = ${"[".repeat(64)}1${"]".repeat(64)}`);
    expect(diagnostic).toMatchObject({ line: 1, column: 69 });
    expect(diagnostic.message).toMatch(/nested more than 64 deep/);
  });

  it("values nested past 64 through a reference", () => {
    const code = lines(`a = ${"[".repeat(40)}b${"]".repeat(40)}`, `b = ${"[".repeat(40)}1${"]".repeat(40)}`);
    expect(refused(code).message).toMatch(/a has values nested more than 64 deep/);
  });

  it("a source over 32 KiB, before scanning", () => {
    expect(refused(`a = "${"x".repeat(FENCE_LIMITS.sourceBytes)}"`).message).toMatch(/longer than 32 KiB/);
  });
});

describe("the fence scanner accepts and normalizes", () => {
  it("statements, with JSON strings, string keys and single separators", () => {
    const result = accepted(lines("root = CoreStackV1([a,b , {k: -1.5e3,'k 2':'it\\'s'}],)", 'a = CoreTextV1("hi")', "b = [a, a, missing, true, null]"));
    expect(result.text).toBe(
      lines('root = CoreStackV1([a, b, {"k": -1.5e3, "k 2": "it\\u0027s"}])', 'a = CoreTextV1("hi")', "b = [a, a, missing, true, null]"),
    );
    expect(result.undefinedNames).toEqual(["missing"]);
    expect(result.pending).toBe(false);
  });

  it("CRLF line ends, indentation, blank lines and comments, none of which reach the text", () => {
    const code = "// heading\r\n  a = CoreTextV1(\"x\") // trailing\r\n\r\n\t# hash line\r\nb = [ # inside\r\n  a,\r\n]\r\n";
    expect(accepted(code).text).toBe(lines('a = CoreTextV1("x")', "b = [a]"));
  });

  it("a comment right after a value", () => {
    expect(accepted("a = 1//note").text).toBe("a = 1");
  });

  it("a string holding a fence, comment markers, quotes and a statement keeps them as its value", () => {
    const value = "```x``` # // 'q' \"d\" x = y( $s @e \u2028";
    const result = accepted(`root = CoreTextV1(${JSON.stringify(value)})`);
    expect(result.text).not.toMatch(/[#/'`$@\u2028]/);
    const parsed = createStreamingParser(FENCE_TEST_SCHEMA).set(result.text, true);
    expect((parsed.root?.props as { value?: unknown }).value).toBe(value);
  });

  it("exactly 400 components, and refuses 401", () => {
    const call = (n: number) => `root = CoreStackV1([${Array.from({ length: n }, () => 'CoreTextV1("x")').join(", ")}])`;
    expect(accepted(call(399)).statements[0]!.counts.elements).toBe(400);
    expect(refused(call(400)).message).toMatch(/more than 400 components/);
  });

  it("components nested exactly 24 deep, and refuses 25", () => {
    const nest = (stacks: number) => `root = ${"CoreStackV1([".repeat(stacks)}CoreTextV1("x")${"])".repeat(stacks)}`;
    expect(accepted(nest(23)).statements[0]!.counts.elementDepth).toBe(24);
    expect(refused(nest(24)).message).toMatch(/nested more than 24 deep/);
  });

  it("exactly 4000 values, and refuses 4001", () => {
    const list = (n: number) => `root = [${Array.from({ length: n }, () => "1").join(", ")}]`;
    expect(accepted(list(3999)).statements[0]!.counts.values).toBe(4000);
    expect(refused(list(4000)).message).toMatch(/more than 4000 values/);
  });

  it("values nested exactly 64 deep", () => {
    expect(accepted(`a = ${"[".repeat(63)}1${"]".repeat(63)}`).statements[0]!.counts.valueDepth).toBe(64);
  });

  it("lists the component names its statements call, once each, sorted", () => {
    expect(accepted(lines('t = CoreTextV1("x")', "root = CoreStackV1([t, CoreCardV1(\"a\"), CoreTextV1(\"y\")])")).types).toEqual([
      "CoreCardV1",
      "CoreStackV1",
      "CoreTextV1",
    ]);
  });

  it("places each statement and each component call it makes, in source order", () => {
    const result = accepted(lines('t = CoreTextV1("x")', "", "  root = CoreStackV1([t,", '    CoreCardV1("a", [CoreTextV1("y")]), CoreTextV1("z")])'));
    expect(result.statements.map(({ name, line, column, calls }) => ({ name, line, column, calls }))).toEqual([
      { name: "t", line: 1, column: 1, calls: [{ type: "CoreTextV1", line: 1, column: 5 }] },
      {
        name: "root",
        line: 3,
        column: 3,
        calls: [
          { type: "CoreStackV1", line: 3, column: 10 },
          { type: "CoreCardV1", line: 4, column: 5 },
          { type: "CoreTextV1", line: 4, column: 22 },
          { type: "CoreTextV1", line: 4, column: 41 },
        ],
      },
    ]);
  });

  it("says whether a statement's value is itself a call", () => {
    const result = accepted(lines('x = [CoreTextV1("a")]', 'root = CoreStackV1(x)'));
    expect(result.statements.map(({ name, called, calls }) => [name, called, calls.length])).toEqual([
      ["x", false, 1],
      ["root", true, 1],
    ]);
  });

  it("counts every occurrence of a reference, and an undefined one as a single leaf", () => {
    const result = accepted(lines('t = CoreTextV1("x")', "root = CoreStackV1([t, t, t, gone])"));
    expect(result.statements.find((s) => s.name === "root")!.counts).toEqual({ elements: 4, elementDepth: 2, values: 9, valueDepth: 4 });
  });
});

describe("the fence scanner while streaming", () => {
  it("holds back an incomplete last statement", () => {
    const result = accepted(lines('a = CoreTextV1("hi")', 'b = CoreTextV1("h'), false);
    expect(result.text).toBe('a = CoreTextV1("hi")');
    expect(result.pending).toBe(true);
  });

  it("holds back a last value that may still grow, without relying on a trailing newline", () => {
    expect(accepted("a = 12", false)).toMatchObject({ text: "", pending: true });
    expect(accepted("a = tru", false)).toMatchObject({ text: "", pending: true });
    expect(accepted('a = CoreTextV1("hi")', false)).toMatchObject({ text: 'a = CoreTextV1("hi")', pending: false });
    expect(accepted("a = 12\n", false)).toMatchObject({ text: "a = 12", pending: false });
    expect(accepted("a = 12", true)).toMatchObject({ text: "a = 12", pending: false });
  });

  it("holds back input that stops inside a token", () => {
    for (const code of ["a = 1.", "a = 1e", "a = -", 'a = "x\\', 'a = "\\u12', "a = 1 /", "a = 1\r"]) {
      expect(accepted(code, false), code).toMatchObject({ text: "", pending: true });
    }
  });

  it("refuses at once what more input cannot repair", () => {
    expect(refused("a = CoreStackV1(]", false).message).toMatch(/"]" where a value should be/);
    expect(refused("```", false).message).toMatch(/backtick/);
  });

  it("refuses an incomplete last statement once the fence is complete", () => {
    expect(refused('a = CoreTextV1("h', true).message).toMatch(/ends inside a statement/);
  });
});
