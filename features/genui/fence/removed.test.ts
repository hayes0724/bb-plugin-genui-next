// What a fence and the agent's check make of a call to a removed component,
// whose pack the ledger still knows: AcmeGaugeV1(label: string), removed.
// The app's library and the server's vocabulary read every row the same way.
//
// A call stands in, whatever its arguments: nested, the fence draws
// "AcmeGaugeV1 is no longer installed." in its place and the rest around it;
// at the root, the fence shows its source with that note. The check says the
// reply would show the note. The answer carries no signature for a removed
// component, so no argument is checked against the one it last had; what its
// arguments hold is still read and counted.
import { describe, expect, it } from "vitest";
import { libraryKeyOf } from "../active-answer";
import { checkAnswer } from "../agent/check";
import { agentContextOf } from "../agent/context";
import { poolOf } from "../agent/pool";
import { appViews } from "../agent/app-views.fixture";
import { parityScenarios } from "../agent/scenarios.fixture";
import { serverVocabulary } from "../agent/vocabulary";
import { buildFenceLibrary } from "./library";
import { prepass, type Prepass } from "./prepass";

const scenario = parityScenarios().find((s) => s.name === "a removed pack")!;
const app = buildFenceLibrary(scenario.answer, libraryKeyOf(scenario.answer), appViews(scenario));
const server = serverVocabulary(scenario.answer, (key) => scenario.views.has(key));
const context = agentContextOf(scenario.source, [], { hasView: (key) => scenario.views.has(key) });
const pool = poolOf(context);

/** The fence's decision (the app's and the server's, which must agree) and the check's text without its first line. */
function read(code: string): { fence: Prepass; check: string } {
  const fence = prepass(code, "closed", app);
  expect(prepass(code, "closed", server)).toEqual(fence);
  return { fence, check: checkAnswer(context, pool, code, context.rev).text.split("\n").slice(1).join("\n") };
}

const NOTE = "AcmeGaugeV1 is no longer installed.";
const STANDS_IN = (column: number, line = 1) => `line ${line}, column ${column}: ${NOTE} The reply would show a note there instead.`;
/** The rendered parse, without lang-core's bookkeeping. */
const tree = (fence: Prepass) => (fence.kind === "render" ? JSON.parse(JSON.stringify(fence.root, (k, v) => (k === "partial" || k === "hasDynamicProps" ? undefined : v))) : fence);

describe("a call to a removed component", () => {
  it("stands in, nested, with its siblings drawn around it", () => {
    const { fence, check } = read('root = CoreStackV1([AcmeGaugeV1("x"), CoreTextV1("after")])');
    expect(tree(fence)).toMatchObject({ typeName: "CoreStackV1", props: { children: [{ typeName: "AcmeGaugeV1", componentId: "root.0" }, { typeName: "CoreTextV1", props: { value: "after" } }] } });
    expect(app.views.byAlias.get("AcmeGaugeV1")).toEqual({ kind: "stand-in", note: NOTE });
    expect(check).toBe(STANDS_IN(21));
  });

  it("refuses at the root with the note", () => {
    const { fence, check } = read('root = AcmeGaugeV1("x")');
    expect(fence).toEqual({ kind: "refused", diagnostics: [{ line: 1, column: 1, message: NOTE, name: "AcmeGaugeV1", statement: "root" }] });
    expect(check).toBe(`line 1, column 8: ${NOTE}`);
  });

  it("stands in when given text joined with a $variable", () => {
    const { fence, check } = read('$n = 1\nroot = CoreStackV1([AcmeGaugeV1("Load " + $n)])');
    expect(fence).toMatchObject({ kind: "render", root: { props: { children: [{ typeName: "AcmeGaugeV1" }] } } });
    expect(check).toBe(STANDS_IN(21, 2));
  });

  it("stands in when given text longer than its last maxLength", () => {
    const { fence, check } = read(`root = CoreStackV1([AcmeGaugeV1("${"x".repeat(300)}")])`);
    expect(fence).toMatchObject({ kind: "render" });
    expect(check).toBe(STANDS_IN(21));
  });

  // The answer carries no signature for a removed component, so its stand-in
  // checks no argument: what its last signature did not take stands in too.
  it.each([
    ["a number", "root = CoreStackV1([AcmeGaugeV1(5)])"],
    ["a component", 'root = CoreStackV1([AcmeGaugeV1(CoreTextV1("in"))])'],
    ["a list", 'root = CoreStackV1([AcmeGaugeV1([CoreTextV1("a")])])'],
    ["no arguments", "root = CoreStackV1([AcmeGaugeV1()])"],
    ["an argument too many", 'root = CoreStackV1([AcmeGaugeV1("x", "y")])'],
  ])("stands in when given %s", (_given, code) => {
    const { fence, check } = read(code);
    expect(fence).toMatchObject({ kind: "render", root: { props: { children: [{ typeName: "AcmeGaugeV1" }] } } });
    expect(check).toBe(STANDS_IN(21));
  });

  it("stands in when given a number $variable, which writes nothing", () => {
    const { fence, check } = read("$n = 1\nroot = CoreStackV1([AcmeGaugeV1($n)])");
    expect(fence).toMatchObject({ kind: "render", state: { $n: 1 } });
    expect(fence.kind === "render" && fence.writers).toEqual({});
    expect(check).toBe(STANDS_IN(21, 2));
  });

  it("still refuses more arguments than any component may declare, saying it was removed", () => {
    const args = Array.from({ length: 17 }, (_, i) => `"${i}"`).join(", ");
    const message = `${NOTE} No call takes more than 16 arguments.`;
    const { fence, check } = read(`root = CoreStackV1([AcmeGaugeV1(${args})])`);
    expect(fence).toEqual({ kind: "refused", diagnostics: [{ line: 1, column: 1, message, name: "AcmeGaugeV1", statement: "root" }] });
    expect(check).toBe(`line 1, column 21: ${message}`);
  });

  it("still reads what its arguments hold: an unknown name refuses, a stand-in there is named, and they count toward the fence's limits", () => {
    expect(read('root = CoreStackV1([AcmeGaugeV1(CoreTxtV1("in"))])').fence).toMatchObject({ kind: "refused", diagnostics: [{ message: "CoreTxtV1 is not a known component." }] });
    expect(read('root = CoreStackV1([AcmeGaugeV1(AcmeGaugeV1("in"))])').check).toBe([STANDS_IN(21), STANDS_IN(33)].join("\n"));
    const deep = Array.from({ length: 30 }).reduce<string>((inner) => `AcmeGaugeV1(${inner})`, '"x"');
    expect(read(`root = CoreStackV1([${deep}])`).fence).toMatchObject({ kind: "refused", diagnostics: [{ message: "root has components nested more than 24 deep" }] });
  });
});
