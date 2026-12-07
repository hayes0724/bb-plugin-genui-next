// The pre-pass on its own (design note §6.1, step by step), against the core
// library built from a real active-set answer.
//
// - Real parses: what a model gets wrong most often (a root call with a
//   missing, wrong-typed or extra argument, or a wrong-typed child) must
//   report lang-core's own error, not "no root". Then the other refusals and
//   the states while streaming.
// - Mocked parses: the second lines behind the scanner (statement count,
//   expressions, state, queries, dynamic props, element limits). They are
//   unreachable while the scanner is right, so each is driven by editing the
//   real parse result, and each must refuse.
import type { ElementNode, ParseResult } from "@openuidev/lang-core";
import { afterEach, describe, expect, it, vi } from "vitest";
import { FENCE_LIMITS } from "../fence-scan";
import { componentPath } from "../paths";
import { BOX_PACK, coreAnswer } from "./fixtures";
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

    it("lists every alias a slot takes, and numbers each item a single slot was given as a list", () => {
      const several = { ...core, slots: new Map([["CoreStackV1", [{ prop: "children", multiple: true, accepts: ["CoreTextV1", "AcmeGaugeV1", "AcmeDialV1"] }]], ["CoreCardV1", [{ prop: "children", multiple: false, accepts: ["CoreTextV1", "AcmeGaugeV1"] }]]]) };
      expect(messages(run('root = CoreStackV1([CoreTextV1("a"), CoreCardV1("b")])', "closed", several))).toEqual(["Item 2 in CoreStackV1.children is CoreCardV1. Use CoreTextV1, AcmeGaugeV1 or AcmeDialV1 here."]);
      expect(messages(run('root = CoreCardV1("t", [CoreStackV1([CoreTextV1("a")]), CoreTextV1("b")])', "closed", several))).toEqual(["Item 1 in CoreCardV1.children is CoreStackV1. Use CoreTextV1 or AcmeGaugeV1 here."]);
    });

    it("refuses every slot problem in a fence, in order, not only the first", () => {
      const decision = run(lines('root = CoreStackV1([BoxBoxV1([CoreTextV1("ok"), CoreCardV1("no")]), b])', 'b = BoxBoxV1([CoreTextV1("ok")], CoreTextV1("no"))'), "closed", boxed());
      expect(messages(decision)).toEqual(["Item 2 in BoxBoxV1.body is CoreCardV1. Use CoreTextV1 here.", "BoxBoxV1.aside is CoreTextV1. Use CoreCardV1 here."]);
    });

    it("has no slot rules for a parent whose renderer is missing: it is a stand-in, and its children are not checked", () => {
      const missing = buildFenceLibrary(coreAnswer({}, [BOX_PACK]), "kc");
      expect(missing.slots.size).toBe(0);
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

    it("has no slot rules for the core pack", () => {
      expect(core.slots.size).toBe(0);
      expect([...boxed().slots]).toEqual([["BoxBoxV1", [{ prop: "body", multiple: true, accepts: ["CoreTextV1"] }, { prop: "aside", multiple: false, accepts: ["CoreCardV1"] }]]]);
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

const element = (typeName: string, props: Record<string, unknown> = {}): ElementNode =>
  ({ type: "element", typeName, props, partial: false, hasDynamicProps: false }) as unknown as ElementNode;
const VALID = 'root = CoreTextV1("a")';

describe("the pre-pass's second lines, on edited parses", () => {
  it.each<[string, (result: ParseResult) => ParseResult, string]>([
    ["a statement count that disagrees with the scanner", (r) => ({ ...r, meta: { ...r.meta, statementCount: r.meta.statementCount + 1 } }), "The scanner and the parser disagree (1 and 2 statements)."],
    ["a root expression", (r) => ({ ...r, rootExpression: { type: "x" } as never }), "State, queries and expressions are not allowed in a fence."],
    ["a state declaration", (r) => ({ ...r, stateDeclarations: { $x: 1 } }), "State, queries and expressions are not allowed in a fence."],
    ["a query", (r) => ({ ...r, queryStatements: [{} as never] }), "State, queries and expressions are not allowed in a fence."],
    ["a mutation", (r) => ({ ...r, mutationStatements: [{} as never] }), "State, queries and expressions are not allowed in a fence."],
    ["an element with dynamic props", (r) => ({ ...r, root: { ...r.root!, hasDynamicProps: true } }), "CoreTextV1 uses state or expressions, which fences do not allow"],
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
    edit.result = (r) => ({ ...r, root: element("CoreStackV1", { children: Array.from({ length: FENCE_LIMITS.elements - 1 }, () => element("CoreTextV1", { value: "a" })) }) });
    expect(run(VALID).kind).toBe("render");
    edit.result = (r) => {
      let root = element("CoreTextV1", { value: "a" });
      for (let i = 1; i < FENCE_LIMITS.elementDepth; i++) root = element("CoreStackV1", { children: [root] });
      return { ...r, root };
    };
    expect(run(VALID).kind).toBe("render");
  });
});
