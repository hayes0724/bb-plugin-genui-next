import { describe, expect, it } from "vitest";
import { FENCE_LIMITS } from "../fence-scan";
import { BOX_PACK } from "../fence/fixtures";
import { componentPath, DEFAULT_LIBRARIES, stylePath } from "../paths";
import type { PackInput } from "../schema";
import { applyCatalogChanges } from "../catalog";
import { GENUI_ENGINE } from "../engine";
import { component, pack } from "../test-fixtures";
import { check, checkAnswer } from "./check";
import { agentContextOf } from "./context";
import { poolOf } from "./pool";
import { GAUGE_PACK, viewOf, withBuiltins } from "./scenarios.fixture";
import { bytesOf, TOOL_TEXT_MAX } from "./text";

const setOf = (extra: PackInput[] = [], libraries: string[] = [], values: Record<string, unknown> = {}, hasView?: (key: string) => boolean) => {
  const context = agentContextOf(viewOf(withBuiltins(extra), [...DEFAULT_LIBRARIES, ...libraries], values).source, [], hasView === undefined ? {} : { hasView });
  return { context, pool: poolOf(context) };
};
const core = setOf();
const run = (source: string, set = core) => checkAnswer(set.context, set.pool, source, set.context.rev);
const lines = (...rows: string[]) => rows.join("\n");

describe("genui_check", () => {
  it("passes a source the fence renders, naming its root and the aliases used", () => {
    expect(run(lines('t = CoreTextV1("Hi")', 'root = CoreCardV1("Status", [t])'))).toEqual({
      refused: false,
      text: `ok ${core.context.rev}\nroot: CoreCardV1\nuses: CoreCardV1, CoreTextV1`,
    });
  });

  it("places an unknown alias at its first use, with suggestions", () => {
    expect(run(lines('root = CoreCardV1("a", [n1, n2])', 'n1 = CoreTxtV1("x")', 'n2 = CoreTxtV1("y")'))).toEqual({
      refused: false,
      text: `diagnostics ${core.context.rev} 1\nline 2, column 6: CoreTxtV1 is not a known component. Did you mean CoreTextV1?`,
    });
  });

  it("places a type mismatch in statement 3 on line 3, with the signature", () => {
    const text = run(lines('a = CoreTextV1("x")', 'b = CoreTextV1("y")', "c = CoreTextV1(5)", "root = CoreStackV1([a, b, c])")).text;
    expect(text.split("\n")[0]).toMatch(new RegExp(`^diagnostics ${core.context.rev.replace(".", "\\.")} \\d+$`));
    expect(text).toContain('\nline 3, column 5: CoreTextV1 /value: field "/value" expects string but got number Signature: CoreTextV1(value: string)');
  });

  it("says a missing root about the whole block", () => {
    expect(run('card = CoreCardV1("t")').text).toBe(`diagnostics ${core.context.rev} 1\nblock: The block has no root: name the top component's statement \`root\`.`);
  });

  it("gives the scanner's own position for what it refuses", () => {
    expect(run(lines('root = CoreTextV1("x")', "x = Query()")).text).toBe(`diagnostics ${core.context.rev} 1\nline 2, column 5: Query is not allowed in a fence`);
  });

  it("refuses a stand-in call where the fence would draw a note, at the call", () => {
    const set = setOf([], [], { [componentPath("core/text@1")]: false });
    expect(run('root = CoreCardV1("a", [CoreTextV1("x")])', set).text).toBe(
      `diagnostics ${set.context.rev} 1\nline 1, column 25: CoreTextV1 is turned off. The reply would show a note there instead.`,
    );
    expect(check(set.context, set.pool, 'root = CoreCardV1("a", [CoreTextV1("x")])', set.context.rev)).toMatchObject({ kind: "diagnostics", diagnostics: [{ rule: "stand-in" }] });
  });

  it("gives a turned-off component's argument count as lang-core does (only a removed one's says it was removed)", () => {
    const set = setOf([], [], { [componentPath("core/text@1")]: false });
    expect(run('root = CoreCardV1("a", [CoreTextV1("x", "y")])', set).text).toBe(
      `diagnostics ${set.context.rev} 1\nline 1, column 25: CoreTextV1: CoreTextV1 takes 1 arg(s), got 2 (1 excess dropped)`,
    );
  });

  it("refuses a call whose whole library is off with the agent's form of the note: the library named, then the command that turns it on", () => {
    const context = agentContextOf(viewOf(withBuiltins(), DEFAULT_LIBRARIES.filter((id) => id !== "interactive")).source, []);
    const set = { context, pool: poolOf(context) };
    const [, line] = run('root = CoreCardV1("a", [InteractiveButtonV1("Yes", "yes")])', set).text.split("\n");
    expect(line).toMatch(
      /^line 1, column 25: InteractiveButtonV1 is unavailable because the interactive library is turned off\. To turn on the library, use `bb genui-next genui library enable interactive`\. The reply would show a note there instead\./,
    );
  });

  it("refuses a stand-in root as the fence does, with suggestions", () => {
    const set = setOf([GAUGE_PACK], ["acme"], {}, (key) => key.startsWith("core."));
    expect(run("root = AcmeGaugeV1(\"g\")", set).text).toBe(`diagnostics ${set.context.rev} 1\nline 1, column 8: AcmeGaugeV1 cannot be shown by this version.`);
  });

  it("places each of two calls of one stand-in in a statement", () => {
    const set = setOf([], [], { [componentPath("core/text@1")]: false });
    const text = run(lines('root = CoreStackV1([CoreCardV1("a"), CoreTextV1("x"),', '  CoreTextV1("y")])'), set).text;
    expect(text.split("\n").slice(1)).toEqual([
      "line 1, column 38: CoreTextV1 is turned off. The reply would show a note there instead.",
      "line 2, column 3: CoreTextV1 is turned off. The reply would show a note there instead.",
    ]);
  });

  it("refuses a child a slot does not take", () => {
    const set = setOf([BOX_PACK], ["box"], {}, () => true);
    expect(run(lines('root = BoxBoxV1([CoreTextV1("ok"), n1])', 'n1 = CoreCardV1("no")'), set).text).toBe(
      `diagnostics ${set.context.rev} 1\nline 1, column 8: Item 2 in BoxBoxV1.body is CoreCardV1. Use CoreTextV1 here.`,
    );
    expect(run('root = BoxBoxV1([CoreTextV1("ok")])', set).text.split("\n")[0]).toBe(`ok ${set.context.rev}`);
    expect(check(set.context, set.pool, 'root = BoxBoxV1([CoreTextV1("ok"), n1])\nn1 = CoreCardV1("no")', set.context.rev)).toMatchObject({ kind: "diagnostics", diagnostics: [{ rule: "slot" }] });
  });

  it("places a slot refusal at the box's own call, inside an array statement too", () => {
    const set = setOf([BOX_PACK], ["box"], {}, () => true);
    const text = run(lines('x = [CoreTextV1("a"), BoxBoxV1([CoreTextV1("b")], CoreTextV1("no"))]', "root = CoreStackV1(x)"), set).text;
    expect(text.split("\n")).toEqual([`diagnostics ${set.context.rev} 1`, "line 1, column 23: BoxBoxV1.aside is CoreTextV1. Use CoreCardV1 here."]);
  });

  it("refuses a slot over its maxItems and a list in a single slot, at the parent's call, as the fence does", () => {
    const set = setOf([BOX_PACK], ["box"], {}, () => true);
    const texts = (n: number) => Array.from({ length: n }, (_, i) => `CoreTextV1("t${i}")`).join(", ");
    expect(run(`root = CoreStackV1([${texts(51)}])`, set).text).toBe(
      `diagnostics ${set.context.rev} 1\nline 1, column 8: CoreStackV1.children has 51 components. Use at most 50 here.`,
    );
    expect(run(`root = CoreStackV1([${texts(50)}])`, set).text.split("\n")[0]).toBe(`ok ${set.context.rev}`);
    expect(run(lines('root = CoreStackV1([b])', 'b = BoxBoxV1([CoreTextV1("a")], [CoreCardV1("c")])'), set).text).toBe(
      `diagnostics ${set.context.rev} 1\nline 2, column 5: BoxBoxV1.aside is a list. Pass one CoreCardV1 directly.`,
    );
    expect(check(set.context, set.pool, `root = CoreStackV1([${texts(51)}])`, set.context.rev)).toMatchObject({ kind: "diagnostics", diagnostics: [{ rule: "slot" }] });
  });

  it("refuses a stale rev with the current one, and a style edit does not make it stale", () => {
    const before = setOf();
    const toggled = setOf([], [], { [componentPath("core/stack@1")]: false });
    const styled = setOf([], [], { [stylePath("accent")]: "neutral" });
    const source = 'root = CoreTextV1("x")';
    expect(checkAnswer(toggled.context, toggled.pool, source, before.context.rev)).toEqual({
      refused: true,
      text: `refused: stale ${toggled.context.rev}\nThe component list changed since that rev. Look up again, or check again with this rev.`,
    });
    expect(checkAnswer(styled.context, styled.pool, source, before.context.rev).text.split("\n")[0]).toBe(`ok ${before.context.rev}`);
  });

  it("decides staleness on the hash alone: a catalog revision that leaves the library alone keeps the check passing", () => {
    const env = { engineVersion: GENUI_ENGINE.engineVersion, nativeRenderers: new Set([...GENUI_ENGINE.nativeRenderers, "acme.gauge"]) };
    const first = withBuiltins([GAUGE_PACK]);
    const retagged = pack("acme", [component("acme/gauge@1", { alias: "AcmeGaugeV1", tags: ["dial"], purpose: "Show a dial." })], { revision: 2 });
    const next = applyCatalogChanges(first, [{ op: "install", pack: retagged }], { expectedRevision: first.revision, env });
    if (!next.ok) throw new Error(JSON.stringify(next.issues));
    const libraries = [...DEFAULT_LIBRARIES, "acme"];
    const before = agentContextOf(viewOf(first, libraries).source, []);
    const after = agentContextOf(viewOf(next.snapshot, libraries).source, []);
    expect(after.answer.catalogRev).toBe(before.answer.catalogRev + 1);
    expect(after.rev.split(".")[1]).toBe(before.rev.split(".")[1]);
    expect(checkAnswer(after, poolOf(after), 'root = CoreTextV1("x")', before.rev).text.split("\n")[0]).toBe(`ok ${after.rev}`);
    // A malformed or foreign token is still stale.
    for (const rev of ["", before.rev.split(".")[1]!, `${before.answer.catalogRev}.000000000000`, `x.${before.rev.split(".")[1]}.y`]) {
      expect(checkAnswer(after, poolOf(after), 'root = CoreTextV1("x")', rev).text.split("\n")[0]).toBe(`refused: stale ${after.rev}`);
    }
  });

  it("places calls in a statement that is not itself a call, each at its own position", () => {
    const set = setOf([], [], { [componentPath("core/card@1")]: false });
    const text = run(lines('x = [CoreTextV1("a"), CoreCardV1("b"), CoreCardV1("c")]', "root = CoreStackV1(x)"), set).text;
    expect(text.split("\n")).toEqual([
      `diagnostics ${set.context.rev} 2`,
      "line 1, column 23: CoreCardV1 is turned off. The reply would show a note there instead.",
      "line 1, column 40: CoreCardV1 is turned off. The reply would show a note there instead.",
    ]);
  });

  it("places every call of a non-call statement by its index, with no fallback merging two", () => {
    const set = setOf([], [], { [componentPath("core/card@1")]: false, [componentPath("core/text@1")]: false });
    const text = run(lines('x = [CoreCardV1("b"), CoreTextV1("a"), CoreCardV1("c")]', "root = CoreStackV1(x)"), set).text;
    expect(text.split("\n").map((line) => line.split(":")[0])).toEqual([`diagnostics ${set.context.rev} 3`, "line 1, column 6", "line 1, column 23", "line 1, column 40"]);
  });

  it("places calls in an object statement by their index too", () => {
    const set = setOf([], [], { [componentPath("core/card@1")]: false });
    const text = run(lines('x = {"a": CoreCardV1("b"), "z": CoreTextV1("t"), "c": CoreCardV1("c")}', "root = CoreStackV1([x])"), set).text;
    expect(text.split("\n").map((line) => line.split(":")[0])).toEqual([`diagnostics ${set.context.rev} 2`, "line 1, column 11", "line 1, column 55"]);
  });

  it("places calls inside a referenced call statement after the statement's own call", () => {
    const set = setOf([], [], { [componentPath("core/text@1")]: false });
    const text = run(lines('root = CoreStackV1([n1])', 'n1 = CoreCardV1("b", [CoreCardV1("c"), CoreTextV1("d")])'), set).text;
    expect(text.split("\n").slice(1)).toEqual(["line 2, column 40: CoreTextV1 is turned off. The reply would show a note there instead."]);
  });

  it("refuses while fences cannot render", () => {
    const tiny = agentContextOf(viewOf(withBuiltins(), DEFAULT_LIBRARIES).source, [], { maxBytes: 100 });
    expect(checkAnswer(tiny, poolOf(tiny), 'root = CoreTextV1("x")', tiny.rev)).toEqual({
      refused: true,
      text: "refused: unavailable too_large\nThe component list is larger than 0 KiB. A fence would show its source instead.",
    });
  });

  it("bounds a long list: whole diagnostics in order, then the exact count left out", () => {
    const rows = Array.from({ length: 300 }, (_, i) => `s${String(i).padStart(3, "0")} = CoreTextV1(${i})`.padEnd(100, " ").replace(/ +$/, (pad) => ` #${"x".repeat(pad.length - 2)}`));
    const source = lines(...rows, `root = CoreStackV1([${rows.map((_, i) => `s${String(i).padStart(3, "0")}`).join(", ")}])`);
    expect(bytesOf(source)).toBeGreaterThan(30_000);
    expect(bytesOf(source)).toBeLessThanOrEqual(FENCE_LIMITS.sourceBytes);
    const text = run(source).text;
    expect(bytesOf(text)).toBeLessThanOrEqual(TOOL_TEXT_MAX);
    const out = text.split("\n");
    const total = Number(out[0]!.split(" ")[2]);
    expect(total).toBeGreaterThanOrEqual(300);
    const shown = out.slice(1, -1);
    expect(shown.length).toBeGreaterThan(10);
    expect(out[out.length - 1]).toBe(`and ${total - shown.length} more (not shown).`);
    const linesShown = shown.map((line) => Number(/^line (\d+),/.exec(line)![1]));
    expect(linesShown).toEqual([...linesShown].sort((a, b) => a - b));
    expect(linesShown[0]).toBe(1);
  });

  it("takes multi-byte source at exactly 32 KiB, and gives the scanner's refusal one byte past", () => {
    const head = 'root = CoreTextV1("';
    const tail = '")';
    const room = FENCE_LIMITS.sourceBytes - bytesOf(head) - bytesOf(tail);
    const exact = `${head}${"€".repeat(Math.floor(room / 3))}${"a".repeat(room % 3)}${tail}`;
    expect(bytesOf(exact)).toBe(FENCE_LIMITS.sourceBytes);
    expect(exact.length).toBeLessThan(32_768);
    // CoreTextV1 takes at most 2,000 characters, so lang-core refuses the value; the scanner took the size.
    expect(run(exact).text).not.toContain("longer than");
    const over = `${head}${"€".repeat(Math.floor(room / 3))}${"a".repeat((room % 3) + 1)}${tail}`;
    expect(run(over).text).toBe(`diagnostics ${core.context.rev} 1\nline 1, column 1: the fence is longer than 32 KiB`);
  });
});
