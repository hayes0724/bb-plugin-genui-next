// @vitest-environment node
//
// The fence scanner's table: what it refuses, and the exact normalized text
// it writes for what it accepts. Accepted rows are checked against
// lang-core's own statement split, so the parser sees exactly the counted
// statements.
import { createStreamingParser, evaluate, parseExpression, split, tokenize } from "@openuidev/lang-core";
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
    ["a $ that does not start a variable name", "a = CoreTextV1($B)", { line: 1, column: 16 }, /"\$" that does not start a \$variable name/],
    ["a $variable whose default is a string", '$a = "x"', { line: 1, column: 6 }, /\$a's default must be a number/],
    ["a $variable whose default is true", "$a = true", { line: 1, column: 6 }, /\$a's default must be a number/],
    ["a $variable whose default reads another", "$a = $b", { line: 1, column: 6 }, /\$a's default must be a number/],
    ["a $variable whose default is an expression", "$a = 1 + 2", { line: 1, column: 8 }, /"\+" after the end of the statement/],
    ["a $variable defined twice", lines("$a = 1", "$a = 2"), { line: 2, column: 1 }, /\$a is defined twice/],
    ["a $variable as a statement's whole value", "a = $b", { line: 1, column: 5 }, /\$b can only be a component's argument/],
    ["a $variable in an array", "a = CoreStackV1([$b])", { line: 1, column: 18 }, /\$b can only be a component's argument/],
    ["a $variable in an object", "a = CoreTextV1({ v: $b })", { line: 1, column: 21 }, /\$b can only be a component's argument/],
    ["an expression as a statement's value", "a = 1 + 2", { line: 1, column: 7 }, /"\+" after the end of the statement/],
    ["an expression in an array", "a = CoreStackV1([1 + 2])", { line: 1, column: 20 }, /"\+" where "," or "\]" should be/],
    ["a string minus a number", 'a = CoreTextV1("x" - 1)', { line: 1, column: 20 }, /strings join with "\+" only/],
    ["a string times a number", 'a = CoreTextV1("x" * 2)', { line: 1, column: 20 }, /strings join with "\+" only/],
    ["a number taken from a joined string", 'a = CoreTextV1("x" + $b - 1)', { line: 1, column: 25 }, /strings join with "\+" only/],
    ["a number minus a string", 'a = CoreTextV1(1 - "x")', { line: 1, column: 20 }, /operators work on numbers and \$variables only/],
    ["a sum run into a string", 'a = CoreTextV1($a + $b + " units")', { line: 1, column: 24 }, /put the sum in parentheses/],
    ["a negated string", 'a = CoreTextV1(-"x" + "y")', { line: 1, column: 17 }, /operators work on numbers and \$variables only/],
    ["a joined string in an array", 'a = CoreStackV1(["x" + $b])', { line: 1, column: 22 }, /"\+" where "," or "\]" should be/],
    ["a joined string as a statement's value", 'a = "x" + 1', { line: 1, column: 9 }, /"\+" after the end of the statement/],
    ["a $variable whose default is a joined string", '$a = "x" + 1', { line: 1, column: 6 }, /\$a's default must be a number/],
    ["a joined string in parentheses", 'a = CoreTextV1(("x" + $b))', { line: 1, column: 17 }, /operators work on numbers and \$variables only/],
    ["an operator on a call", 'a = CoreTextV1(CoreTextV1("x") * 2)', { line: 1, column: 32 }, /operators work on numbers and \$variables only/],
    ["an operator on a reference", "a = CoreTextV1(b * 2)", { line: 1, column: 18 }, /operators work on numbers and \$variables only/],
    ["a comparison", "a = CoreTextV1($b > 1)", { line: 1, column: 19 }, /">" is outside/],
    ["a remainder", "a = CoreTextV1($b % 2)", { line: 1, column: 19 }, /"%" is outside/],
    ["empty parentheses", "a = CoreTextV1(())", { line: 1, column: 17 }, /"\)" where a value should be/],
    ["parentheses around a string", 'a = CoreTextV1(("x"))', { line: 1, column: 17 }, /operators work on numbers and \$variables only/],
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

  it("17 $variables, and accepts 16", () => {
    const declare = (n: number) => Array.from({ length: n }, (_, i) => `$v${i} = ${i}`);
    expect(accepted(lines(...declare(16), "root = CoreTextV1($v0)")).state).toHaveLength(16);
    expect(refused(lines(...declare(17), "root = CoreTextV1($v0)"))).toMatchObject({ line: 17, column: 1, message: expect.stringMatching(/more than 16 \$variables/) });
  });

  it("an expression of 33 nodes, and accepts 32", () => {
    // $a + 1 + 1 … : n terms make 2n - 1 nodes.
    const sum = (terms: number) => ["$a", ...Array.from({ length: terms - 1 }, () => "1")].join(" + ");
    // 16 terms are 31 nodes; a leading minus on $a makes 32. 17 terms are 33.
    expect(accepted(lines("$a = 0", `root = CoreTextV1(-${sum(16)})`)).ok).toBe(true);
    expect(refused(lines("$a = 0", `root = CoreTextV1(${sum(17)})`))).toMatchObject({ line: 2, message: expect.stringMatching(/more than 32 parts/) });
  });

  it("an expression nested 9 deep, and accepts 8", () => {
    const nest = (depth: number) => "-(".repeat(depth - 1) + "$a" + ")".repeat(depth - 1);
    expect(accepted(lines("$a = 0", `root = CoreTextV1(${nest(8)})`)).ok).toBe(true);
    expect(refused(lines("$a = 0", `root = CoreTextV1(${nest(9)})`))).toMatchObject({ line: 2, message: expect.stringMatching(/nested more than 8 deep/) });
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

describe("the fence scanner's $variables and expressions", () => {
  it("normalizes declarations and expressions, parenthesizing every inner operation", () => {
    const result = accepted(
      lines(
        "$level = 40",
        "$low = -3",
        "root = CoreStackV1([CoreTextV1($level), CoreTextV1($level*2+1), CoreTextV1(-$level), CoreTextV1(($level - 1) / 2),",
        "  CoreTextV1($level-1), CoreTextV1(- 5), CoreTextV1(-(5)), CoreTextV1(1 - -2), CoreTextV1(2 * ($low + 1)), CoreTextV1(-($level * 2))])",
      ),
    );
    expect(result.text).toBe(
      lines(
        "$level = 40",
        "$low = -3",
        "root = CoreStackV1([CoreTextV1($level), CoreTextV1(($level * 2) + 1), CoreTextV1(-$level), CoreTextV1(($level - 1) / 2), CoreTextV1($level - 1), CoreTextV1(-5), CoreTextV1(-5), CoreTextV1(1 - -2), CoreTextV1(2 * ($low + 1)), CoreTextV1(-($level * 2))])",
      ),
    );
    expect(result.state).toEqual([
      { name: "$level", value: 40 },
      { name: "$low", value: -3 },
    ]);
    expect(result.undeclaredState).toEqual([]);
    const parsed = createStreamingParser(FENCE_TEST_SCHEMA).set(result.text, true);
    expect(parsed.stateDeclarations).toEqual({ $level: 40, $low: -3 });
  });

  it("lists a $variable read but never declared", () => {
    expect(accepted("root = CoreTextV1($b * $a)").undeclaredState).toEqual(["$a", "$b"]);
  });

  it("still escapes a $ inside a string", () => {
    expect(accepted('$a = 1\nroot = CoreTextV1("$a")').text).toBe('$a = 1\nroot = CoreTextV1("\\u0024a")');
  });

  it("keeps division apart from comments", () => {
    expect(accepted("$a = 4\nroot = CoreTextV1($a / 2) // half\n# note").text).toBe("$a = 4\nroot = CoreTextV1($a / 2)");
  });

  it("holds back a declaration whose number may still grow, and an expression cut at an operator", () => {
    expect(accepted("$a = 4", false)).toMatchObject({ text: "", pending: true });
    expect(accepted("$a = 4\nroot = CoreTextV1($a /", false)).toMatchObject({ text: "$a = 4", pending: true });
    expect(accepted("$a = 4\nroot = CoreTextV1($a *", false)).toMatchObject({ text: "$a = 4", pending: true });
    expect(accepted("$a = 4\nroot = CoreTextV1(($a", false)).toMatchObject({ text: "$a = 4", pending: true });
  });
});

describe("the fence scanner's string joins", () => {
  /** The single argument of `root = CoreTextV1(...)` in the normalized text, evaluated by lang-core. */
  function joined(arg: string, state: Record<string, number> = { $level: 40, $a: 1, $b: 2 }) {
    const declarations = Object.entries(state).map(([name, value]) => `${name} = ${value}`);
    const result = accepted(lines(...declarations, `root = CoreTextV1(${arg})`));
    const text = result.text.split("\n").at(-1)!.slice("root = CoreTextV1(".length, -1);
    const value = evaluate(parseExpression(tokenize(text)), { getState: (name) => state[name], resolveRef: () => undefined });
    return { text, value };
  }

  it.each([
    ['"Level " + $level', '"Level " + $level', "Level 40"],
    ['"Level " + $level * 2 + "%"', '("Level " + ($level * 2)) + "%"', "Level 80%"],
    ['$level + " units"', '$level + " units"', "40 units"],
    ['$level * 2 + " units"', '($level * 2) + " units"', "80 units"],
    ['($a + $b) + " units"', '($a + $b) + " units"', "3 units"],
    ['"Total " + ($a + $b)', '"Total " + ($a + $b)', "Total 3"],
    ['"Set " + "it"', '"Set " + "it"', "Set it"],
    ['"Level " + $level / 4', '"Level " + ($level / 4)', "Level 10"],
  ])("accepts %s, written as %s, which lang-core joins to %s", (arg, text, value) => {
    expect(joined(arg)).toEqual({ text, value });
  });

  it("counts every string and operation as a part: 16 joined strings, and refuses 17", () => {
    const strings = (n: number) => Array.from({ length: n }, (_, i) => `"s${i}"`).join(" + ");
    expect(joined(strings(16)).value).toBe(Array.from({ length: 16 }, (_, i) => `s${i}`).join(""));
    expect(refused(`root = CoreTextV1(${strings(17)})`).message).toMatch(/more than 32 parts/);
  });

  it("holds back a join cut at its operator while streaming", () => {
    expect(accepted('$a = 4\nroot = CoreTextV1("Level " +', false)).toMatchObject({ text: "$a = 4", pending: true });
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
