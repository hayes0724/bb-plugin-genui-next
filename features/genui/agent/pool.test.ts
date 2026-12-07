import { describe, expect, it } from "vitest";
import { componentPath, DEFAULT_LIBRARIES } from "../paths";
import { agentContextOf } from "./context";
import { didYouMean, editDistance, poolOf, suggestionsFor, wordsOf } from "./pool";
import { GAUGE_PACK, hundred, parityScenarios, viewOf, withBuiltins } from "./scenarios.fixture";

const contextOf = (name: string) => {
  const scenario = parityScenarios().find((s) => s.name === name)!;
  return agentContextOf(scenario.source, [], { hasView: (key) => scenario.views.has(key) });
};

describe("the lookup pool", () => {
  it("holds every alias a fence knows, callable or a stand-in, with its reason and note", () => {
    const pool = poolOf(contextOf("a renderer missing"));
    const byAlias = [...pool].sort((a, b) => (a.alias < b.alias ? -1 : 1));
    expect(byAlias.map(({ alias, kind, reason, note }) => ({ alias, kind, reason, note }))).toEqual([
      { alias: "AcmeGaugeV1", kind: "stand-in", reason: "renderer-missing", note: "AcmeGaugeV1 cannot be shown by this version." },
      { alias: "CoreCardV1", kind: "callable", reason: undefined, note: undefined },
      { alias: "CoreStackV1", kind: "callable", reason: undefined, note: undefined },
      { alias: "CoreTableV1", kind: "callable", reason: undefined, note: undefined },
      { alias: "CoreTextV1", kind: "callable", reason: undefined, note: undefined },
      { alias: "InteractiveButtonV1", kind: "callable", reason: undefined, note: undefined },
      { alias: "InteractiveMetricV1", kind: "callable", reason: undefined, note: undefined },
      { alias: "InteractiveSliderV1", kind: "callable", reason: undefined, note: undefined },
    ]);
    expect(byAlias[0]!.descriptor.purpose).toBe("Show a gauge.");
  });

  it("keeps a removed contract's descriptor from the ledger", () => {
    const removed = poolOf(contextOf("a removed pack")).find((entry) => entry.alias === "AcmeGaugeV1")!;
    expect(removed).toMatchObject({ kind: "stand-in", reason: "removed", id: "acme/gauge@1" });
    expect(removed.descriptor.tags).toEqual(["meter"]);
  });

  it("names a turned-off component's reason", () => {
    const off = viewOf(withBuiltins(), DEFAULT_LIBRARIES, { [componentPath("core/text@1")]: false }).source;
    expect(poolOf(agentContextOf(off, [])).find((entry) => entry.alias === "CoreTextV1")).toMatchObject({ kind: "stand-in", reason: "component-off" });
  });

  it("matches the vocabulary's names exactly", () => {
    for (const scenario of parityScenarios()) {
      const context = agentContextOf(scenario.source, [], { hasView: (key) => scenario.views.has(key) });
      const pool = poolOf(context);
      expect(new Set(pool.filter((e) => e.kind === "callable").map((e) => e.alias))).toEqual(context.vocabulary.callable);
      expect(new Set(pool.filter((e) => e.kind === "stand-in").map((e) => e.alias))).toEqual(new Set(context.vocabulary.unavailable.keys()));
    }
  });
});

describe("suggestions", () => {
  it("measures edit distance up to a limit", () => {
    expect(editDistance("coretextv1", "coretextv1", 3)).toBe(0);
    expect(editDistance("coretexv1", "coretextv1", 3)).toBe(1);
    expect(editDistance("cardcorev1", "corecardv1", 3)).toBe(4);
    expect(editDistance("a", "abcdefgh", 3)).toBe(4);
  });

  it("splits names and prose into words, without versions", () => {
    expect([...wordsOf("CoreTextV1")]).toEqual(["core", "text"]);
    expect([...wordsOf("A titled card, that groups.")]).toEqual(["titled", "card", "that", "groups"]);
  });

  it("offers near aliases first, then shared words, at most three, callable only", () => {
    const core = poolOf(contextOf("core"));
    expect(suggestionsFor("CoreTxtV1", core)).toEqual(["CoreTextV1"]);
    expect(suggestionsFor("coretextv1", core)).toEqual(["CoreTextV1"]);
    expect(suggestionsFor("TextBlock", core)).toEqual(["CoreTextV1"]);
    expect(suggestionsFor("Zebra", core)).toEqual([]);
    const off = poolOf(contextOf("core, Text off"));
    expect(suggestionsFor("CoreTextV1", off)).not.toContain("CoreTextV1");
    const big = poolOf(agentContextOf(hundred().source, [], { hasView: () => true }));
    expect(suggestionsFor("CoreTabel", big).length).toBeLessThanOrEqual(3);
  });

  it("ranks by a stand-in's tags and purpose", () => {
    const pool = poolOf(contextOf("core, Text off"));
    // CoreTextV1 is off: "A paragraph of plain text." shares no word with Card, Stack, Slider or Metric, and no alias is near.
    expect(suggestionsFor("CoreTextV1", pool)).toEqual([]);
    expect(suggestionsFor("CoreTextV2", pool)).toEqual([]);
    const gauge = poolOf(contextOf("a renderer missing"));
    expect(suggestionsFor("Gauge", gauge)).toEqual([]);
  });

  it("writes the suggestion sentence", () => {
    expect(didYouMean([])).toBe("");
    expect(didYouMean(["A"])).toBe(" Did you mean A?");
    expect(didYouMean(["A", "B", "C"])).toBe(" Did you mean A, B or C?");
  });
});
