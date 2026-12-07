// The server's vocabulary reads every fence name as the app's library does:
// the same JSON schema, the same callable set, the same stand-ins with the
// same notes, the same recipe expansions and the same binding shapes,
// under each catalog state.
import { describe, expect, it } from "vitest";
import { libraryKeyOf } from "../active-answer";
import { GENUI_ENGINE } from "../engine";
import { buildFenceLibrary } from "../fence/library";
import { readFileSync } from "node:fs";
import { genuiView } from "../app";
import { COMPONENTS_HEADING } from "../components-section";
import { HINTS, NOTES } from "../fence/vocabulary";
import { poolOf } from "./pool";
import { agentContextOf } from "./context";
import { FENCE_VIEWS } from "../fence/views";
import { appViews } from "./app-views.fixture";
import { parityScenarios } from "./scenarios.fixture";
import { serverVocabulary } from "./vocabulary";

describe("the server's vocabulary", () => {
  it("serves exactly the renderers the app has views for", () => {
    expect(new Set(Object.keys(FENCE_VIEWS))).toEqual(new Set(GENUI_ENGINE.nativeRenderers));
  });

  it.each(parityScenarios().map((scenario) => [scenario.name, scenario] as const))("matches the app's library: %s", (_name, scenario) => {
    const app = buildFenceLibrary(scenario.answer, libraryKeyOf(scenario.answer), appViews(scenario));
    const server = serverVocabulary(scenario.answer, (key) => scenario.views.has(key));
    expect(server.schema).toEqual(app.schema);
    expect([...server.unavailable]).toEqual([...app.unavailable]);
    expect([...server.callable].sort()).toEqual([...app.callable].sort());
    expect([...server.slots]).toEqual([...app.slots]);
    expect([...server.recipes]).toEqual([...app.recipes]);
    expect(server.shapes).toEqual(app.shapes);
  });

  it("has the states it claims: callable names, stand-ins of every kind", () => {
    const byName = new Map(parityScenarios().map((s) => [s.name, serverVocabulary(s.answer, (key) => s.views.has(key))]));
    expect([...byName.get("core")!.callable].sort()).toEqual(["CoreCardV1", "CoreStackV1", "CoreTableV1", "CoreTextV1", "InteractiveButtonV1", "InteractiveMetricV1", "InteractiveSliderV1"]);
    expect(byName.get("core, Text off")!.unavailable.get("CoreTextV1")).toBe("CoreTextV1 is turned off.");
    // A component off with its whole library: the shared cause names the library, not "turned off".
    expect(byName.get("core, Interactive off")!.unavailable.get("InteractiveButtonV1")).toBe("InteractiveButtonV1 is unavailable because the interactive library is turned off.");
    expect(byName.get("core, Interactive off")!.callable.has("CoreTextV1")).toBe(true);
    // An answer that does not name the library still says it is the library that is off.
    expect(NOTES["pack-off"]("XV1")).toBe("XV1 is unavailable because its library is turned off.");
    expect(byName.get("a renderer missing")!.unavailable.get("AcmeGaugeV1")).toBe("AcmeGaugeV1 cannot be shown by this version.");
    expect(byName.get("a recipe")!.callable.has("MineStatusV1")).toBe(true);
    expect(byName.get("a recipe")!.recipes.get("MineStatusV1")).toEqual({ nodes: 2, depth: 2, slots: {} });
    expect(byName.get("a recipe over a missing renderer")!.unavailable.get("BlindMeterV1")).toBe("BlindMeterV1 needs AcmeGaugeV1, which this version of GenUI Next cannot display.");
    expect(byName.get("a removed pack")!.unavailable.get("AcmeGaugeV1")).toBe("AcmeGaugeV1 is no longer installed.");
    expect(byName.get("100 contracts")!.callable.size).toBeGreaterThan(90);
    // Every callable slot has a count rule; restricted ones also list what they take.
    const core = [
      ["CoreCardV1", [{ prop: "children", multiple: true, maxItems: 50 }]],
      ["CoreStackV1", [{ prop: "children", multiple: true, maxItems: 50 }]],
      ["CoreTableV1", [{ prop: "footer", multiple: false }]],
    ];
    expect([...byName.get("core")!.slots]).toEqual(core);
    expect([...byName.get("a restricted slot")!.slots.keys()].sort()).toEqual(["BoxBoxV1", "CoreCardV1", "CoreStackV1", "CoreTableV1"]);
    expect([...byName.get("a recipe with a restricted slot")!.slots].filter(([alias]) => alias.startsWith("Panel"))).toEqual([
      ["PanelPanelV1", [{ prop: "body", multiple: true, maxItems: 5, accepts: ["CoreTextV1"] }]],
      ["PanelShelfV1", [{ prop: "items", multiple: true, maxItems: 5, accepts: ["PanelPanelV1"] }]],
    ]);
  });

  it("says only that a component cannot be displayed when the answer does not name what a recipe reaches", () => {
    const { answer, views } = parityScenarios().find((s) => s.name === "a recipe")!;
    const recipe = answer.recipes[0]!;
    const lost = { ...answer, recipes: [{ ...recipe, template: { use: "gone/thing@1", props: {} } }] };
    expect(serverVocabulary(lost, (key) => views.has(key)).unavailable.get(recipe.alias)).toBe(`${recipe.alias} needs a component this version of GenUI Next cannot display.`);
  });
});

describe("a component off with its whole library, per surface", () => {
  const scenario = () => parityScenarios().find((s) => s.name === "core, Interactive off")!;
  const CAUSE = "InteractiveButtonV1 is unavailable because the interactive library is turned off.";

  it("the chat's card: the cause, then where to turn it on in settings; no command and no backticks (the fence renders plain text)", () => {
    const { answer } = scenario();
    const card = buildFenceLibrary(answer, libraryKeyOf(answer), appViews(scenario())).views.byAlias.get("InteractiveButtonV1");
    expect(card).toEqual({ kind: "stand-in", note: `${CAUSE} You can turn it on in GenUI Next → Generative UI → Components.` });
    const note = (card as { note: string }).note;
    expect(note).not.toContain("`");
    expect(note).not.toContain("bb ");
    expect(note).not.toContain("library enable");
  });

  it("the chat's hint names the settings as they are labelled: the plugin's name, the Generative UI view, the Components section", () => {
    const name = (JSON.parse(readFileSync(new URL("../../../package.json", import.meta.url), "utf8")) as { bb: { name: string } }).bb.name;
    expect(HINTS.chat("pack-off")).toBe(`You can turn it on in ${name} → ${genuiView.label} → ${COMPONENTS_HEADING}.`);
  });

  it("the agent's tools: the same cause, then the command; none without the library's ID", () => {
    const context = agentContextOf(scenario().source, []);
    const entry = poolOf(context).find((e) => e.alias === "InteractiveButtonV1")!;
    expect(entry.note).toBe(`${CAUSE} To turn on the library, use \`bb genui-next genui library enable interactive\`.`);
    expect(HINTS.agent("pack-off")).toBeNull();
  });

  it("only a library that is off has a hint: a component turned off on its own keeps its words on both surfaces", () => {
    for (const reason of ["component-off", "dependency-off", "renderer-missing", "removed"] as const) {
      expect(HINTS.chat(reason), reason).toBeNull();
      expect(HINTS.agent(reason, "interactive"), reason).toBeNull();
    }
    const off = parityScenarios().find((s) => s.name === "core, Text off")!;
    expect(buildFenceLibrary(off.answer, libraryKeyOf(off.answer), appViews(off)).views.byAlias.get("CoreTextV1")).toEqual({ kind: "stand-in", note: "CoreTextV1 is turned off." });
    expect(poolOf(agentContextOf(off.source, [])).find((e) => e.alias === "CoreTextV1")!.note).toBe("CoreTextV1 is turned off.");
  });
});
