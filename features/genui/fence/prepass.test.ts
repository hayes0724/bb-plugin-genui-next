// The pre-pass on its own (design note §6.1, step by step), against the core
// library built from a real active-set answer.
//
// - Real parses: what a model gets wrong most often (a root call with a
//   missing, wrong-typed or extra argument, or a wrong-typed child) must
//   report lang-core's own error, not "no root". Then the other refusals and
//   the states while streaming, and $variables: what binds where, and who
//   writes each.
// - Mocked parses: the second lines behind the scanner (statement count,
//   expressions, state, queries, dynamic props, element limits). They are
//   unreachable while the scanner is right, so each is driven by editing the
//   real parse result, and each must refuse.
import type { ElementNode, ParseResult } from "@openuidev/lang-core";
import { afterEach, describe, expect, it, vi } from "vitest";
import { FENCE_LIMITS } from "../fence-scan";
import { componentPath } from "../paths";
import type { CustomDefinition } from "../custom";
import { BOX_PACK, coreAnswer, customAnswer, recipesAnswer, REACTIVE_EXAMPLE } from "./fixtures";
import { FENCE_VIEWS } from "./views";
import { buildFenceLibrary } from "./library";
import { prepass, type Prepass } from "./prepass";

/** When set, edits each parse result before the pre-pass sees it. */
const edit = vi.hoisted(() => ({ result: null as null | ((result: ParseResult) => ParseResult) }));
vi.mock("@openuidev/lang-core", async (original) => {
  const actual = await original<typeof import("@openuidev/lang-core")>();
  return {
    ...actual,
    createStreamingParser: (...args: Parameters<typeof actual.createStreamingParser>) => {
      const parser = actual.createStreamingParser(...args);
      return {
        ...parser,
        set: (text: string, complete: boolean) => {
          const result = parser.set(text, complete);
          return edit.result === null ? result : edit.result(result);
        },
      };
    },
  };
});

afterEach(() => {
  edit.result = null;
});

const core = buildFenceLibrary(coreAnswer(), "k1");
const STATE_PROGRAM = REACTIVE_EXAMPLE;
const run = (code: string, status: "streaming" | "closed" | "unclosed" = "closed", fence = core) => prepass(code, status, fence);
const messages = (decision: Prepass) => (decision.kind === "refused" ? decision.diagnostics.map((d) => d.message) : []);
const lines = (...rows: string[]) => rows.join("\n");
const NO_ROOT = "The block has no root: name the top component's statement `root`.";

function refusedWith(decision: Prepass, ...parts: string[]) {
  expect(decision.kind).toBe("refused");
  const all = messages(decision).join("\n");
  for (const part of parts) expect(all).toContain(part);
  expect(all).not.toContain("no root");
}

describe("the pre-pass on real parses", () => {
  it("renders a valid card with the normalized text and its parse root", () => {
    const decision = run(`root = CoreCardV1('Status', [CoreTextV1("All good.")])`);
    expect(decision.kind).toBe("render");
    if (decision.kind !== "render") return;
    expect(decision.text).toBe('root = CoreCardV1("Status", [CoreTextV1("All good.")])');
    expect(decision.root.typeName).toBe("CoreCardV1");
  });

  it.each([
    ["a root call missing a required argument", "root = CoreCardV1()", ["CoreCardV1", "title"]],
    ["a root call with no value", "root = CoreTextV1()", ["CoreTextV1", "value"]],
    ["a root argument of the wrong type", "root = CoreTextV1(1)", ["CoreTextV1", "value"]],
    ["a root slot given a string", 'root = CoreCardV1("t", "notarray")', ["CoreCardV1", "children"]],
    ["a root call with too many arguments", 'root = CoreTextV1("a", "b", "c", "d", "e")', ["CoreTextV1"]],
    ["a child argument of the wrong type", 'root = CoreCardV1("t", [CoreTextV1(1)])', ["CoreTextV1", "value"]],
  ])("reports lang-core's error, not 'no root', for %s", (_, code, parts) => {
    refusedWith(run(code), ...parts);
  });

  it("says 'no root' when no statement is named root", () => {
    const decision = run('card = CoreCardV1("t")');
    expect(messages(decision)).toEqual([NO_ROOT]);
  });

  it("refuses an unknown name for the whole fence, before parsing", () => {
    expect(messages(run("root = UnknownWidget()"))).toEqual(["UnknownWidget is not a known component."]);
  });

  it("names what a refusal is about, for the checker to place it, and the fence still shows line 1", () => {
    const unknown = run('root = CoreCardV1("t", [n1])\nn1 = UnknownWidget()');
    expect(unknown.kind === "refused" && unknown.diagnostics).toEqual([
      { line: 1, column: 1, message: "UnknownWidget is not a known component.", name: "UnknownWidget" },
    ]);
    const typed = run('t = CoreTextV1("a")\nroot = CoreCardV1(5, [t])');
    expect(typed.kind === "refused" && typed.diagnostics[0]).toMatchObject({ line: 1, column: 1, name: "CoreCardV1", statement: "root" });
    const off = buildFenceLibrary(coreAnswer({ [componentPath("core/card@1")]: false }), "k2");
    const standIn = run('root = CoreCardV1("t")', "closed", off);
    expect(standIn.kind === "refused" && standIn.diagnostics).toEqual([
      { line: 1, column: 1, message: "CoreCardV1 is turned off.", name: "CoreCardV1", statement: "root" },
    ]);
  });

  describe("slot restrictions", () => {
    const BoxView = () => null;
    const boxed = (values: Record<string, unknown> = {}) => buildFenceLibrary(coreAnswer(values, [BOX_PACK]), "kb", { ...FENCE_VIEWS, "box.box": BoxView });

    it("refuses a child a slot does not take, saying what it takes", () => {
      const decision = run('root = BoxBoxV1([CoreTextV1("ok"), CoreCardV1("no")])', "closed", boxed());
      expect(decision.kind === "refused" && decision.diagnostics).toEqual([
        { line: 1, column: 1, message: "Item 2 in BoxBoxV1.body is CoreCardV1. Use CoreTextV1 here.", name: "BoxBoxV1", statement: "root", componentId: "root", code: "slot" },
      ]);
    });

    it("refuses one in a single slot, and in a box written in another statement", () => {
      const decision = run(lines('root = CoreStackV1([b])', 'b = BoxBoxV1([CoreTextV1("ok")], CoreTextV1("no"))'), "closed", boxed());
      expect(messages(decision)).toEqual(["BoxBoxV1.aside is CoreTextV1. Use CoreCardV1 here."]);
      expect(decision.kind === "refused" && decision.diagnostics[0]).toMatchObject({ statement: "b", componentId: "b", code: "slot" });
    });

    it("names the statement a box written inline in an array statement belongs to", () => {
      const decision = run(lines('x = [CoreTextV1("a"), BoxBoxV1([CoreCardV1("no")])]', "root = CoreStackV1(x)"), "closed", boxed());
      expect(decision.kind === "refused" && decision.diagnostics[0]).toMatchObject({ name: "BoxBoxV1", statement: "x", componentId: "x.1", code: "slot" });
    });

    it("lists every alias a slot takes, and refuses a list in a single slot once, naming what it takes", () => {
      const several = { ...core, slots: new Map([["CoreStackV1", [{ prop: "children", multiple: true, maxItems: 50, accepts: ["CoreTextV1", "AcmeGaugeV1", "AcmeDialV1"] }]], ["CoreCardV1", [{ prop: "children", multiple: false, accepts: ["CoreTextV1", "AcmeGaugeV1"] }]]]) };
      expect(messages(run('root = CoreStackV1([CoreTextV1("a"), CoreCardV1("b")])', "closed", several))).toEqual(["Item 2 in CoreStackV1.children is CoreCardV1. Use CoreTextV1, AcmeGaugeV1 or AcmeDialV1 here."]);
      expect(messages(run('root = CoreCardV1("t", [CoreStackV1([CoreTextV1("a")]), CoreTextV1("b")])', "closed", several))).toEqual(["CoreCardV1.children is a list. Pass one component directly (CoreTextV1 or AcmeGaugeV1)."]);
    });

    it("refuses every slot problem in a fence, in order, not only the first", () => {
      const decision = run(lines('root = CoreStackV1([BoxBoxV1([CoreTextV1("ok"), CoreCardV1("no")]), b])', 'b = BoxBoxV1([CoreTextV1("ok")], CoreTextV1("no"))'), "closed", boxed());
      expect(messages(decision)).toEqual(["Item 2 in BoxBoxV1.body is CoreCardV1. Use CoreTextV1 here.", "BoxBoxV1.aside is CoreTextV1. Use CoreCardV1 here."]);
    });

    it("has no slot rules for a parent whose renderer is missing: it is a stand-in, and its children are not checked", () => {
      const missing = buildFenceLibrary(coreAnswer({}, [BOX_PACK]), "kc");
      expect(missing.slots.has("BoxBoxV1")).toBe(false);
      expect(run('root = CoreStackV1([BoxBoxV1([CoreCardV1("no")])])', "closed", missing).kind).toBe("render");
    });

    it("renders children the slots take", () => {
      expect(run('root = BoxBoxV1([CoreTextV1("a"), CoreTextV1("b")], CoreCardV1("c"))', "closed", boxed()).kind).toBe("render");
    });

    it("leaves a stand-in's children alone: the note shows in its place", () => {
      const off = boxed({ [componentPath("box/box@1")]: false });
      expect(run('root = CoreStackV1([BoxBoxV1([CoreCardV1("no")])])', "closed", off).kind).toBe("render");
    });

    it("refuses while streaming once the box's statement is complete, since more text cannot fix it", () => {
      expect(run('root = BoxBoxV1([CoreCardV1("no"), ', "streaming", boxed()).kind).toBe("waiting");
      expect(messages(run('root = BoxBoxV1([CoreCardV1("no")])\nn1 = CoreTextV1("pa', "streaming", boxed()))).toEqual([
        "Item 1 in BoxBoxV1.body is CoreCardV1. Use CoreTextV1 here.",
      ]);
    });

    it("has count rules only for the core pack's slots, and both kinds for the box's", () => {
      expect([...core.slots]).toEqual([
        ["CoreCardV1", [{ prop: "children", multiple: true, maxItems: 50 }]],
        ["CoreStackV1", [{ prop: "children", multiple: true, maxItems: 50 }]],
        ["CoreTableV1", [{ prop: "footer", multiple: false }]],
      ]);
      expect(boxed().slots.get("BoxBoxV1")).toEqual([
        { prop: "body", multiple: true, maxItems: 5, accepts: ["CoreTextV1"] },
        { prop: "aside", multiple: false, accepts: ["CoreCardV1"] },
      ]);
    });
  });

  describe("slot counts", () => {
    const BoxView = () => null;
    const boxed = (values: Record<string, unknown> = {}) => buildFenceLibrary(coreAnswer(values, [BOX_PACK]), "kb", { ...FENCE_VIEWS, "box.box": BoxView });
    const texts = (n: number) => `[${Array.from({ length: n }, (_, i) => `CoreTextV1("t${i}")`).join(", ")}]`;

    it("refuses more children than a slot's maxItems, saying how many it takes, and renders exactly that many", () => {
      const decision = run(`root = CoreStackV1(${texts(51)})`);
      expect(decision.kind === "refused" && decision.diagnostics).toEqual([
        { line: 1, column: 1, message: "CoreStackV1.children has 51 components. Use at most 50 here.", name: "CoreStackV1", statement: "root", componentId: "root", code: "slot" },
      ]);
      expect(run(`root = CoreStackV1(${texts(50)})`).kind).toBe("render");
    });

    it("counts the components a slot draws, through nested lists", () => {
      expect(messages(run(`root = CoreStackV1([${texts(30)}, ${texts(21)}])`))).toEqual(["CoreStackV1.children has 51 components. Use at most 50 here."]);
    });

    it("refuses a list in a single slot once, whatever it holds, and a list in a slot that takes any component", () => {
      expect(messages(run('root = BoxBoxV1([CoreTextV1("a")], [CoreCardV1("ok")])', "closed", boxed()))).toEqual(["BoxBoxV1.aside is a list. Pass one CoreCardV1 directly."]);
      expect(messages(run('root = BoxBoxV1([CoreTextV1("a")], [CoreTextV1("no"), CoreTextV1("no")])', "closed", boxed()))).toEqual(["BoxBoxV1.aside is a list. Pass one CoreCardV1 directly."]);
      expect(messages(run('root = BoxBoxV1([CoreTextV1("a")], [])', "closed", boxed()))).toEqual(["BoxBoxV1.aside is a list. Pass one CoreCardV1 directly."]);
      const single = { ...core, slots: new Map([["CoreCardV1", [{ prop: "children", multiple: false }]]]) };
      expect(messages(run('root = CoreCardV1("t", [CoreTextV1("a")])', "closed", single))).toEqual(["CoreCardV1.children is a list. Pass one component directly."]);
    });

    it("refuses a list in Table's footer, which takes one component", () => {
      expect(messages(run('root = CoreTableV1(["A"], [["1"]], "c", [CoreTextV1("a"), CoreTextV1("b")])'))).toEqual(["CoreTableV1.footer is a list. Pass one component directly."]);
      expect(run('root = CoreTableV1(["A"], [["1"]], "c", CoreTextV1("a"))').kind).toBe("render");
    });

    it("reports the count first, then each item the slot does not take", () => {
      const body = '[CoreTextV1("a"), CoreTextV1("b"), CoreTextV1("c"), CoreTextV1("d"), CoreTextV1("e"), CoreCardV1("no")]';
      expect(messages(run(`root = BoxBoxV1(${body})`, "closed", boxed()))).toEqual([
        "BoxBoxV1.body has 6 components. Use at most 5 here.",
        "Item 6 in BoxBoxV1.body is CoreCardV1. Use CoreTextV1 here.",
      ]);
    });

    it("holds a recipe call to its own slot's maxItems", () => {
      const recipes = buildFenceLibrary(recipesAnswer(), "k2");
      expect(messages(run(`root = TwiceV1(${texts(51)})`, "closed", recipes))).toEqual(["TwiceV1.body has 51 components. Use at most 50 here."]);
      expect(run(`root = TwiceV1(${texts(50)})`, "closed", recipes).kind).toBe("render");
    });

    it("leaves a stand-in's children uncounted", () => {
      const off = boxed({ [componentPath("box/box@1")]: false });
      expect(run('root = CoreStackV1([BoxBoxV1([CoreTextV1("a")], [CoreCardV1("x"), CoreCardV1("y")])])', "closed", off).kind).toBe("render");
    });

    it("refuses while streaming once the parent's statement is complete, since more text only adds children", () => {
      expect(run(`root = CoreStackV1(${texts(51).slice(0, -1)}, `, "streaming").kind).toBe("waiting");
      expect(messages(run(`root = CoreStackV1(${texts(51)})\nn1 = CoreTextV1("pa`, "streaming"))).toEqual(["CoreStackV1.children has 51 components. Use at most 50 here."]);
    });
  });

  it("refuses an unavailable root with its reason", () => {
    const off = buildFenceLibrary(coreAnswer({ [componentPath("core/card@1")]: false }), "k2");
    expect(messages(run('root = CoreCardV1("t")', "closed", off))).toEqual(["CoreCardV1 is turned off."]);
  });

  it("refuses an empty fence once it is complete, and waits while it streams", () => {
    expect(messages(run(""))).toEqual(["The block has no statements."]);
    expect(messages(run("// only a comment", "unclosed"))).toEqual(["The block has no statements."]);
    expect(run("", "streaming").kind).toBe("waiting");
  });

  it("waits, rather than refusing, while a root call is still arriving", () => {
    expect(run("root = CoreCardV1(", "streaming").kind).toBe("waiting");
    expect(run("root = CoreTextV1()\n", "streaming").kind).toBe("waiting");
  });

  it("refuses the scanner's refusals with their position", () => {
    const decision = run("root = CoreTextV1($x)");
    expect(decision.kind).toBe("refused");
    if (decision.kind !== "refused") return;
    expect(decision.diagnostics[0]).toMatchObject({ line: 1 });
  });
});

describe("the pre-pass on $variables", () => {
  it("renders a bound program with its defaults and the writer of each variable", () => {
    const decision = run(STATE_PROGRAM);
    expect(decision).toMatchObject({ kind: "render", state: { $level: 40 }, writers: { $level: "interactive/slider@1#value" } });
  });

  it("stores no variable that only components without a binding read", () => {
    const decision = run('$k = 3\nroot = CoreCardV1("t", [InteractiveMetricV1("Twice", $k * 2), InteractiveSliderV1("Fixed", 4, 0, 10)])');
    expect(decision).toMatchObject({ kind: "render", state: { $k: 3 } });
    expect(decision.kind === "render" && decision.writers).toEqual({});
  });

  it("lists a writer once for two Sliders on one variable, and each writer of a variable sorted", () => {
    const two = run('$a = 1\nroot = CoreCardV1("t", [InteractiveSliderV1("One", $a, 0, 10), InteractiveSliderV1("Two", $a, 0, 10)])');
    expect(decision(two).writers).toEqual({ $a: "interactive/slider@1#value" });
  });

  it("does not count a computed value in a bound prop as writing back: only a whole $variable is a writer", () => {
    expect(decision(run('$a = 2\nroot = CoreCardV1("t", [InteractiveSliderV1("Double", $a * 2, 0, 10), InteractiveMetricV1("A", $a)])')).writers).toEqual({});
    expect(decision(run('$a = 2\nroot = InteractiveSliderV1("Negated", -$a, -10, 10)')).writers).toEqual({});
    expect(decision(run('$a = 2\nroot = CoreCardV1("t", [InteractiveSliderV1("Double", $a * 2, 0, 10), InteractiveSliderV1("A", $a, 0, 10)])')).writers).toEqual({
      $a: "interactive/slider@1#value",
    });
  });

  it("does not count a binding to a stand-in as a writer", () => {
    const off = buildFenceLibrary(coreAnswer({ [componentPath("interactive/slider@1")]: false }), "k2");
    const decision = run(STATE_PROGRAM, "closed", off);
    expect(decision).toMatchObject({ kind: "render", state: { $level: 40 } });
    expect(decision.kind === "render" && decision.writers).toEqual({});
  });

  it("accepts every number operator and a negation, nested", () => {
    expect(run('$a = 2\n$b = -1.5\nroot = InteractiveMetricV1("m", -($a + $b) * 3 / ($a - 1))').kind).toBe("render");
  });

  it.each([
    ["a variable", 'root = CoreTextV1("Level " + $a)'],
    ["a product, then more text", 'root = CoreTextV1("Level " + $a * 2 + "%")'],
    ["a sum in parentheses", 'root = CoreTextV1(($a + 1) + " units")'],
    ["text on both sides", 'root = CoreTextV1("a" + "b" + $a)'],
    ["a Button's label and answer", 'root = InteractiveButtonV1("Pick " + $a, "I pick " + $a)'],
  ])("renders text joined with %s in a string prop", (_, line) => {
    const decision = run(`$a = 1\n${line}`);
    expect(decision.kind).toBe("render");
    if (decision.kind === "render") expect(decision.writers).toEqual({});
  });

  it.each([
    ["a variable alone", 'root = CoreTextV1($a)', "CoreTextV1's value is a string prop"],
    ["a number expression", 'root = CoreTextV1($a + 1)', "CoreTextV1's value is a string prop"],
    ["a label", 'root = InteractiveSliderV1($a, $a, 0, 10)', "InteractiveSliderV1's label is a string prop"],
    ["a Button's answer", 'root = InteractiveButtonV1("Pick", $a * 2)', "InteractiveButtonV1's answer is a string prop"],
  ])("refuses a number where text is needed: %s, with its line", (_, line, message) => {
    const decision = run(`$a = 1\n${line}`);
    refusedWith(decision, message, 'a number is not text: join it with text, as "Total " + $a');
    if (decision.kind === "refused") expect(decision.diagnostics[0]).toMatchObject({ line: 2 });
  });

  it.each([
    ["a Metric's value", 'root = InteractiveMetricV1("m", "x" + $a)', "InteractiveMetricV1's value is a number prop"],
    ["a Slider's bound value", 'root = InteractiveSliderV1("s", "x" + $a, 0, 10)', "InteractiveSliderV1's value is a number prop"],
  ])("refuses joined text where a number is needed: %s", (_, line, message) => {
    refusedWith(run(`$a = 1\n${line}`), message, "joined text is not a number");
  });

  it("refuses a variable in a prop that is neither number nor string, with its line", () => {
    const decision = run('$a = 1\nroot = CoreCardV1("t", $a)');
    refusedWith(decision, "CoreCardV1's children is a slot prop", "can only be the value of a number prop, or of a string prop as text joined with +");
    if (decision.kind === "refused") expect(decision.diagnostics[0]).toMatchObject({ line: 2 });
  });

  it("refuses a variable read but never declared once complete, and waits while streaming", () => {
    const code = 'root = CoreCardV1("t", [InteractiveMetricV1("m", $gone * 2)])';
    expect(messages(run(code))).toEqual(["$gone is read but never declared."]);
    expect(run(code, "unclosed").kind).toBe("refused");
    expect(run(code, "streaming").kind).toBe("waiting");
  });

  it("refuses a comparison and a ternary in the scanner", () => {
    expect(run('$a = 1\nroot = InteractiveMetricV1("m", $a > 1)').kind).toBe("refused");
    expect(run('$a = 1\nroot = InteractiveMetricV1("m", $a > 1 ? 2 : 3)').kind).toBe("refused");
  });
});

function decision(d: Prepass) {
  if (d.kind !== "render") throw new Error(`expected render, got ${JSON.stringify(d)}`);
  return d;
}

const element = (typeName: string, props: Record<string, unknown> = {}): ElementNode =>
  ({ type: "element", typeName, props, partial: false, hasDynamicProps: false }) as unknown as ElementNode;
/** `n` texts in stacks of at most 50 (a stack's maxItems): `n + ceil(n / 50)` elements. */
const stacked = (n: number): ElementNode[] =>
  Array.from({ length: Math.ceil(n / 50) }, (_, k) => element("CoreStackV1", { children: Array.from({ length: Math.min(50, n - k * 50) }, () => element("CoreTextV1", { value: "a" })) }));
const VALID = 'root = CoreTextV1("a")';
const QUERIES = "Queries, mutations and top-level expressions are not allowed in a fence.";
const STATE_DISAGREE = "The scanner and the parser disagree about the $variables.";
const ref = (n: string) => ({ k: "StateRef", n });
const num = (v: unknown) => ({ k: "Num", v });
const str = (v: unknown) => ({ k: "Str", v });
/** The state program's parse with a Text in place of its root. */
const textValue = (value: unknown) => (r: ParseResult): ParseResult => ({ ...r, root: element("CoreTextV1", { value }) });
/** The state program's parse with the Metric's value replaced. */
const metricValue = (value: unknown) => (r: ParseResult): ParseResult => ({ ...r, root: element("InteractiveMetricV1", { label: "m", value }) });

describe("the pre-pass's second lines, on edited parses", () => {
  it.each<[string, (result: ParseResult) => ParseResult, string]>([
    ["a statement count that disagrees with the scanner", (r) => ({ ...r, meta: { ...r.meta, statementCount: r.meta.statementCount + 1 } }), "The scanner and the parser disagree (1 and 2 statements)."],
    ["a root expression", (r) => ({ ...r, rootExpression: { type: "x" } as never }), QUERIES],
    ["a query", (r) => ({ ...r, queryStatements: [{} as never] }), QUERIES],
    ["a mutation", (r) => ({ ...r, mutationStatements: [{} as never] }), QUERIES],
    ["a state declaration the scanner did not read", (r) => ({ ...r, stateDeclarations: { $x: 1 } }), STATE_DISAGREE],
    ["an element of an unknown name", (r) => ({ ...r, root: element("CoreCardV1", { children: [element("Sneaky")] }) }), "Sneaky is not a known component"],
    ["a value of an unexpected kind", (r) => ({ ...r, root: element("CoreTextV1", { value: { type: "ref", name: "x" } }) }), "a ref value is not allowed"],
    [
      `${FENCE_LIMITS.elements + 1} elements`,
      (r) => ({ ...r, root: element("CoreStackV1", { children: Array.from({ length: FENCE_LIMITS.elements }, () => element("CoreTextV1", { value: "a" })) }) }),
      "The block is larger than a fence may render.",
    ],
    [
      `elements nested ${FENCE_LIMITS.elementDepth + 1} deep`,
      (r) => {
        let root = element("CoreTextV1", { value: "a" });
        for (let i = 0; i < FENCE_LIMITS.elementDepth; i++) root = element("CoreStackV1", { children: [root] });
        return { ...r, root };
      },
      "The block is larger than a fence may render.",
    ],
  ])("refuses %s", (_, change, message) => {
    edit.result = change;
    expect(messages(run(VALID))).toEqual([message]);
  });

  it.each<[string, (result: ParseResult) => ParseResult, string]>([
    ["a default that is not a number", (r) => ({ ...r, stateDeclarations: { $level: "40" } }), STATE_DISAGREE],
    ["a default the parser left out", (r) => ({ ...r, stateDeclarations: {} }), STATE_DISAGREE],
    ["a read of an undeclared variable", metricValue(ref("$other")), "$other is read but never declared."],
    ["a number node that holds a string", metricValue({ k: "BinOp", op: "+", left: ref("$level"), right: num("1") }), "a Num expression is not allowed"],
    ["a comparison", metricValue({ k: "BinOp", op: ">", left: ref("$level"), right: num(1) }), "the > operator is not allowed"],
    ["a logical not", metricValue({ k: "UnaryOp", op: "!", operand: ref("$level") }), "the ! operator is not allowed"],
    ["a ternary", metricValue({ k: "Ternary", cond: ref("$level"), then: num(1), else: num(2) }), "a Ternary expression is not allowed"],
    ["a member read", metricValue({ k: "Member", obj: ref("$level"), field: "x" }), "a Member expression is not allowed"],
    ["a bare number node", metricValue(num(1)), "a Num expression is not allowed"],
    ["a bare string node", textValue(str("x")), "a Str expression is not allowed"],
    ["a string node that holds a number", textValue({ k: "BinOp", op: "+", left: str(1), right: ref("$level") }), "a Str expression is not allowed"],
    ["text in a product", textValue({ k: "BinOp", op: "+", left: str("x"), right: { k: "BinOp", op: "*", left: str("y"), right: ref("$level") } }), "text can only be joined with +"],
    ["text negated", textValue({ k: "BinOp", op: "+", left: str("x"), right: { k: "UnaryOp", op: "-", operand: str("y") } }), "text can only be joined with +"],
    [
      `an expression of ${FENCE_LIMITS.expressionNodes + 1} nodes`,
      metricValue(Array.from({ length: FENCE_LIMITS.expressionNodes / 2 }, () => 0).reduce<unknown>((left) => ({ k: "BinOp", op: "+", left, right: num(1) }), ref("$level"))),
      `an expression of more than ${FENCE_LIMITS.expressionNodes} parts is not allowed`,
    ],
    ["a variable inside an array", (r) => ({ ...r, root: element("CoreCardV1", { title: "t", children: [ref("$level")] }) }), "$variables and expressions can only be a component's argument."],
    ["a variable inside an object", (r) => ({ ...r, root: element("CoreCardV1", { title: "t", children: [{ a: ref("$level") }] }) }), "$variables and expressions can only be a component's argument."],
  ])("refuses %s in a state program", (_, change, message) => {
    edit.result = change;
    expect(messages(run(STATE_PROGRAM))).toEqual([expect.stringContaining(message)]);
  });

  it("renders an expression of exactly the most parts", () => {
    // A negation and 15 sums over one variable: 1 + 15 × 2 + 1 = 32 parts.
    const sums = Array.from({ length: (FENCE_LIMITS.expressionNodes - 2) / 2 }, () => 0).reduce<unknown>((left) => ({ k: "BinOp", op: "+", left, right: num(1) }), ref("$level"));
    edit.result = metricValue({ k: "UnaryOp", op: "-", operand: sums });
    expect(run(STATE_PROGRAM).kind).toBe("render");
  });

  it("says 'no root' from the scanner's statements when lang-core does not", () => {
    edit.result = (r) => ({ ...r, meta: { ...r.meta, errors: r.meta.errors.filter((e) => e.code !== "no-root") } });
    expect(messages(run('card = CoreCardV1("t")'))).toEqual([NO_ROOT]);
  });

  it("refuses a root statement that left no root and no error, without saying 'no root'", () => {
    edit.result = (r) => ({ ...r, root: null, meta: { ...r.meta, errors: [] } });
    expect(messages(run(VALID))).toEqual(["The block's root could not be read."]);
    expect(run(VALID, "streaming").kind).toBe("waiting");
  });

  it("renders at the element limits exactly", () => {
    // 1 stack + 391 texts in 8 stacks = 400.
    edit.result = (r) => ({ ...r, root: element("CoreStackV1", { children: stacked(391) }) });
    expect(run(VALID).kind).toBe("render");
    edit.result = (r) => {
      let root = element("CoreTextV1", { value: "a" });
      for (let i = 1; i < FENCE_LIMITS.elementDepth; i++) root = element("CoreStackV1", { children: [root] });
      return { ...r, root };
    };
    expect(run(VALID).kind).toBe("render");
  });
});

describe("the pre-pass on a recipe's restricted slot", () => {
  const panel: CustomDefinition = {
    name: "panel",
    alias: "PanelV1",
    purpose: "A card that takes only text.",
    props: [{ name: "body", type: { type: "slot", multiple: true, maxItems: 5, accepts: ["core/text@1"] }, optional: true }],
    template: { use: "CoreCardV1", props: { title: { value: "Panel" }, children: { input: "body" } } },
    examples: [{ title: "Empty", props: {} }],
  };
  const fence = buildFenceLibrary(customAnswer([panel]), "k3");

  it("refuses a child the recipe's slot does not take, in the same words as a native slot", () => {
    expect(messages(run('root = PanelV1([CoreTextV1("a"), CoreCardV1("b")])', "closed", fence))).toEqual(["Item 2 in PanelV1.body is CoreCardV1. Use CoreTextV1 here."]);
    expect(run('root = PanelV1([CoreTextV1("a")])', "closed", fence).kind).toBe("render");
  });
});

describe("the pre-pass on a recipe call that uses a $variable", () => {
  const recipes = buildFenceLibrary(recipesAnswer(), "k2");
  const NOTE = "is a custom component, which cannot take $variables or expressions yet: not as an argument, and not in the components placed inside it.";

  it.each([
    ["as its argument", '$a = 1\nroot = StatusCardV1($a)'],
    ["in a slot child", '$a = 1\nroot = TwiceV1([InteractiveSliderV1("Level", $a, 0, 10)])'],
    ["deeper in a slot child", '$a = 1\nroot = TwiceV1([CoreStackV1([InteractiveMetricV1("m", $a * 2)])])'],
  ])("refuses one %s, naming the recipe and its line", (_, code) => {
    const decision = run(code, "closed", recipes);
    if (decision.kind !== "refused") throw new Error(`expected a refusal, got ${decision.kind}`);
    expect(decision.diagnostics).toHaveLength(1);
    expect(decision.diagnostics[0]!.message).toMatch(new RegExp(`^(StatusCardV1|TwiceV1) ${NOTE.replace(/[$.:,]/g, "\\$&")}$`));
    expect(decision.diagnostics[0]).toMatchObject({ line: 2, statement: "root" });
  });

  it("renders the same recipe with literal arguments and literal slot children", () => {
    expect(run('root = TwiceV1([InteractiveSliderV1("Level", 4, 0, 10)])', "closed", recipes).kind).toBe("render");
  });
});

describe("the pre-pass on recipe calls: a call counts its full expansion", () => {
  const recipes = buildFenceLibrary(recipesAnswer(), "k2");
  const texts = (n: number) => Array.from({ length: n }, () => element("CoreTextV1", { value: "a" }));
  const withRoot = (root: ElementNode) => (r: ParseResult) => ({ ...r, root });
  const decide = (root: ElementNode) => {
    edit.result = withRoot(root);
    return run(VALID, "closed", recipes);
  };
  const OVER = "The block is larger than a fence may render.";

  it("renders a recipe call as its expansion plus its slot content once per placement", () => {
    // TwiceV1: 3 nodes, its body placed twice. 1 + 3 + 2 × 1 = 6.
    expect(run('root = CoreStackV1([TwiceV1([CoreTextV1("x")])])', "closed", recipes).kind).toBe("render");
    // 1 stack + 3 + 2 × 198 (194 texts in 4 stacks) = 400, then one more.
    expect(decide(element("CoreStackV1", { children: [element("TwiceV1", { body: stacked(194) })] })).kind).toBe("render");
    expect(messages(decide(element("CoreStackV1", { children: [element("TwiceV1", { body: stacked(194) }), element("CoreTextV1", { value: "b" })] })))).toEqual([OVER]);
  });

  it("reaches 400 and 401 only through a 2 × 2 forward, counting the slot content only through its placements", () => {
    // 1 stack + FourV1's 7 + 4 × 98 = 400. Counted once more on its own, it would be 498.
    const inner = [element("CoreStackV1", { children: texts(49) }), element("CoreStackV1", { children: texts(47) })];
    expect(decide(element("CoreStackV1", { children: [element("FourV1", { inner })] })).kind).toBe("render");
    expect(messages(decide(element("CoreStackV1", { children: [element("FourV1", { inner }), element("CoreTextV1", { value: "b" })] })))).toEqual([OVER]);
  });

  it("multiplies a capped count and caps again, so a huge slot is over, never wrapped", () => {
    expect(messages(decide(element("FourV1", { inner: texts(FENCE_LIMITS.elements + 1) })))).toEqual([OVER]);
  });

  it("adds nothing for an unplaced slot, but still walks it: a disallowed value there refuses", () => {
    // 392 texts in 8 stacks: 400 elements, the most an unplaced slot's content may hold on its own.
    expect(decide(element("CoreStackV1", { children: [element("UnusedV1", { line: "x", extra: stacked(392) })] })).kind).toBe("render");
    expect(messages(decide(element("UnusedV1", { line: "x", extra: [element("Sneaky")] })))).toEqual(["Sneaky is not a known component"]);
    const sum = { k: "BinOp", op: "+", left: { k: "Num", v: 1 }, right: { k: "Num", v: 2 } };
    expect(messages(decide(element("UnusedV1", { line: "x", extra: [element("CoreTextV1", { value: sum })] })))).toEqual([
      'CoreTextV1\'s value is a string prop: a number is not text: join it with text, as "Total " + $a.',
    ]);
  });

  it("holds an unplaced slot's content to its own bounds", () => {
    let deep = element("CoreTextV1", { value: "a" });
    for (let i = 0; i < FENCE_LIMITS.elementDepth; i++) deep = element("CoreStackV1", { children: [deep] });
    expect(messages(decide(element("UnusedV1", { line: "x", extra: [deep] })))).toEqual([OVER]);
  });

  it("bounds depth by where the slot content lands: at the limit and one past it", () => {
    // FourV1's input lands at level 4 under the call; a chain of k stacks over a text is k + 1 deep.
    const chain = (levels: number) => {
      let root = element("CoreTextV1", { value: "a" });
      for (let i = 1; i < levels; i++) root = element("CoreStackV1", { children: [root] });
      return root;
    };
    // Root FourV1 at level 1: content root at level 4, so content of depth limit − 3 reaches the limit.
    expect(decide(element("FourV1", { inner: [chain(FENCE_LIMITS.elementDepth - 3)] })).kind).toBe("render");
    expect(messages(decide(element("FourV1", { inner: [chain(FENCE_LIMITS.elementDepth - 2)] })))).toEqual([OVER]);
    // A call with nothing placed is as deep as its expansion: FourV1 is 3.
    expect(decide(chainOver(element("FourV1", {}), FENCE_LIMITS.elementDepth - 3)).kind).toBe("render");
    expect(messages(decide(chainOver(element("FourV1", {}), FENCE_LIMITS.elementDepth - 2)))).toEqual([OVER]);
  });
});

/** `node` under `levels` stacks. */
function chainOver(node: ElementNode, levels: number): ElementNode {
  let root = node;
  for (let i = 0; i < levels; i++) root = element("CoreStackV1", { children: [root] });
  return root;
}
