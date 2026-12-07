// The server's vocabulary reads every fence name as the app's library does:
// the same JSON schema, the same callable set, the same stand-ins with the
// same notes, under each catalog state.
import { createElement } from "react";
import { describe, expect, it } from "vitest";
import { libraryKeyOf } from "../active-answer";
import { GENUI_ENGINE } from "../engine";
import { buildFenceLibrary } from "../fence/library";
import { FENCE_VIEWS } from "../fence/views";
import { parityScenarios, type Scenario } from "./scenarios.fixture";
import { serverVocabulary } from "./vocabulary";

/** The app's views for a scenario: the shipped ones, and a plain one for each fixture renderer. */
export function appViews(scenario: Scenario): Record<string, (typeof FENCE_VIEWS)[string]> {
  const Plain = () => createElement("span");
  return Object.fromEntries([...scenario.views].map((key) => [key, FENCE_VIEWS[key] ?? Plain]));
}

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
  });

  it("has the states it claims: callable names, stand-ins of every kind", () => {
    const byName = new Map(parityScenarios().map((s) => [s.name, serverVocabulary(s.answer, (key) => s.views.has(key))]));
    expect([...byName.get("core")!.callable].sort()).toEqual(["CoreCardV1", "CoreStackV1", "CoreTextV1"]);
    expect(byName.get("core, Text off")!.unavailable.get("CoreTextV1")).toBe("CoreTextV1 is turned off.");
    expect(byName.get("a renderer missing")!.unavailable.get("AcmeGaugeV1")).toBe("AcmeGaugeV1 cannot be shown by this version.");
    expect(byName.get("a recipe")!.unavailable.get("MineStatusV1")).toBe("MineStatusV1 is a custom component; those do not render in fences yet.");
    expect(byName.get("a removed pack")!.unavailable.get("AcmeGaugeV1")).toBe("AcmeGaugeV1 is no longer installed.");
    expect(byName.get("100 contracts")!.callable.size).toBeGreaterThan(90);
  });
});
