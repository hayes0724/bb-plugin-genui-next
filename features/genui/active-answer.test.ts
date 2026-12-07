// genui.activeSet: the active set projected for rendering fences. Signatures
// only, every installed contract that is not callable with its reason, the
// resolved style apart from the library, and a size cap.
import { describe, expect, it } from "vitest";
import { ACTIVE_SET_MAX_BYTES, activeSetAnswerSchema, projectActiveSet, UNAVAILABLE_REASONS, type AnswerSource } from "./active-answer";
import { resolveActiveSet } from "./active-set";
import { applyCatalogChanges, emptyCatalog, restoreCatalog, type CatalogSnapshot } from "./catalog";
import { componentPath, LIBRARIES_PATH, stylePath } from "./paths";
import { selectionFromValues } from "./selection";
import { customAnswer, RECIPES, recipesAnswer } from "./fence/fixtures";
import { component, envFor, pack, threePackFixture } from "./test-fixtures";

const fixture = threePackFixture();
const env = envFor(fixture);

function catalogOf(changes: Parameters<typeof applyCatalogChanges>[1], base: CatalogSnapshot = emptyCatalog(), e = env): CatalogSnapshot {
  const result = applyCatalogChanges(base, changes, { expectedRevision: base.revision, env: e });
  if (!result.ok) throw new Error(JSON.stringify(result.issues));
  return result.snapshot;
}

const installAll = () => catalogOf(fixture.map((p) => ({ op: "install" as const, pack: p })));

function source(catalog: CatalogSnapshot, values: Record<string, unknown>): AnswerSource {
  return {
    appearance: { epoch: "e1", seq: 7, catalogRev: catalog.revision, values },
    catalog,
    active: resolveActiveSet(catalog, selectionFromValues(values)),
  };
}

const allOn = { [LIBRARIES_PATH]: ["core", "reports", "custom"] };

describe("the active set answer", () => {
  it("carries the stamp, the callable signatures with their renderer keys, and enabled", () => {
    const answer = projectActiveSet(source(installAll(), allOn), []);
    expect(answer).toMatchObject({ epoch: "e1", seq: 7, catalogRev: 1, enabled: true, issues: [] });
    const card = answer.callable.find((c) => c.id === "core/card@1")!;
    expect(card).toEqual({
      id: "core/card@1",
      alias: "Card",
      rendererKey: "core.card",
      stateBindings: [],
      actions: [],
      signature: {
        text: "Card(title: string, children?: Component[])",
        params: [
          { position: 0, name: "title", type: { type: "string", maxLength: 120 }, optional: false },
          { position: 1, name: "children", type: { type: "slot", multiple: true, maxItems: 20 }, optional: true },
        ],
      },
    });
    expect(activeSetAnswerSchema.parse(answer)).toEqual(answer);
  });

  it("carries the props a callable contract binds to state", () => {
    const binding = pack("binding", [component("binding/level@1", { alias: "Level", props: [{ name: "level", type: { type: "number" }, optional: false }], examples: [{ title: "One", props: { level: 1 } }], stateBindings: ["level"], implementation: { kind: "native", implementationId: "binding.level", rendererKey: "binding.level", version: "1.0.0" } })], { minEngineVersion: "1.1.0" });
    const e = { ...env, nativeRenderers: new Set([...env.nativeRenderers, "binding.level"]) };
    const catalog = catalogOf([...fixture, binding].map((p) => ({ op: "install" as const, pack: p })), emptyCatalog(), e);
    const answer = projectActiveSet(source(catalog, { [LIBRARIES_PATH]: ["core", "binding"] }), []);
    expect(answer.callable.find((c) => c.id === "binding/level@1")?.stateBindings).toEqual(["level"]);
    expect(activeSetAnswerSchema.parse(answer)).toEqual(answer);
  });

  it("carries a callable contract's declared actions, without their descriptions", () => {
    const asks = pack("asks", [
      component("asks/button@1", {
        actions: [
          {
            name: "answer",
            description: "Not for the fence.",
            payload: [{ name: "text", type: { type: "string", maxLength: 500 }, optional: false, description: "Not either." }],
          },
        ],
      }),
    ], { minEngineVersion: "1.2.0" });
    const catalog = catalogOf([{ op: "install", pack: asks }], emptyCatalog(), envFor([asks]));
    const answer = projectActiveSet(source(catalog, { [LIBRARIES_PATH]: ["asks"] }), []);
    expect(answer.callable.find((c) => c.id === "asks/button@1")!.actions).toEqual([
      { name: "answer", payload: [{ name: "text", type: { type: "string", maxLength: 500 }, optional: false }] },
    ]);
    expect(activeSetAnswerSchema.parse(answer)).toEqual(answer);
  });

  it("lists every installed contract that is not callable, with its reason", () => {
    const values = { [LIBRARIES_PATH]: ["core", "custom"], [componentPath("core/card@1")]: false };
    const reasons = Object.fromEntries(projectActiveSet(source(installAll(), values), []).unavailable.map((u) => [u.id, u.reason]));
    expect(reasons["core/card@1"]).toBe("component-off");
    expect(reasons["reports/view-00@1"]).toBe("pack-off");
    expect(reasons["custom/status-card@1"]).toBe("dependency-off");
  });

  it("lists a pack the engine cannot serve as renderer-missing", () => {
    const withoutTable = { ...env, nativeRenderers: new Set([...env.nativeRenderers].filter((k) => k !== "core.table")) };
    // Installed under an engine with the Table renderer, read under one without it.
    const restored = restoreCatalog(installAll().state, withoutTable);
    if (!restored.ok) throw new Error(JSON.stringify(restored.issues));
    const answer = projectActiveSet(source(restored.snapshot, allOn), []);
    expect(answer.unavailable.find((u) => u.id === "core/table@1")).toMatchObject({ reason: "renderer-missing" });
  });

  it("carries a callable recipe in recipes, with its template as stored and its expansion", () => {
    const answer = projectActiveSet(source(installAll(), allOn), []);
    expect(answer.callable.map((c) => c.id)).not.toContain("custom/status-card@1");
    expect(answer.unavailable.map((u) => u.id)).not.toContain("custom/status-card@1");
    expect(answer.recipes.find((r) => r.id === "custom/status-card@1")).toEqual({
      id: "custom/status-card@1",
      alias: "CustomStatusCardV1",
      signature: {
        text: "CustomStatusCardV1(heading: string, detail?: string)",
        params: [
          { position: 0, name: "heading", type: { type: "string", maxLength: 100 }, optional: false },
          { position: 1, name: "detail", type: { type: "string", maxLength: 200 }, optional: true },
        ],
      },
      stateBindings: [],
      template: {
        use: "core/card@1",
        props: { title: { input: "heading" }, children: { nodes: [{ use: "core/text@1", props: { label: { value: "Details" } } }] } },
      },
      expansion: { nodes: 2, depth: 2, slots: {} },
    });
    expect(activeSetAnswerSchema.parse(answer)).toEqual(answer);
  });

  it("counts each slot input's placements through nested recipes: twice, 2 × 2 forwarded, and never", () => {
    const answer = recipesAnswer();
    const expansion = (alias: string) => answer.recipes.find((r) => r.alias === alias)!.expansion;
    // Stack > two cards, each holding the input: it lands under the cards, at level 3.
    expect(expansion("TwiceV1")).toEqual({ nodes: 3, depth: 2, slots: { body: { placements: 2, depth: 3 } } });
    // Stack > two TwiceV1, each placing the forwarded input twice.
    expect(expansion("FourV1")).toEqual({ nodes: 7, depth: 3, slots: { inner: { placements: 4, depth: 4 } } });
    // TwiceV1's stack > its two cards > the passed card, drawn twice: 1 + 2 + 2 × 1 nodes, 3 deep; the input lands under it, at level 4, twice.
    expect(expansion("WrappedV1")).toEqual({ nodes: 5, depth: 3, slots: { inner: { placements: 2, depth: 4 } } });
    expect(expansion("UnusedV1")).toEqual({ nodes: 1, depth: 1, slots: { extra: { placements: 0, depth: 0 } } });
    // A template names contracts by ID, as stored, whatever alias the definition used.
    expect(answer.recipes.find((r) => r.alias === "FourV1")!.template).toMatchObject({ use: "core/stack@1", props: { children: { nodes: [{ use: "custom/twice@1" }, { use: "custom/twice@1" }] } } });
  });

  it("lists a recipe whose dependency is off as dependency-off, and a removed one as removed; never a recipe reason", () => {
    expect(UNAVAILABLE_REASONS).not.toContain("recipe");
    const off = customAnswer([RECIPES.status], { [componentPath("core/text@1")]: false });
    expect(off.recipes.map((r) => r.id)).toEqual([]);
    expect(off.unavailable.find((u) => u.id === "custom/status-card@1")).toMatchObject({ reason: "dependency-off" });
    const before = installAll();
    const after = catalogOf([{ op: "remove", packId: "custom" }], before);
    const removed = projectActiveSet(source(after, allOn), []);
    expect(removed.unavailable.find((u) => u.id === "custom/status-card@1")).toMatchObject({ reason: "removed" });
    expect(removed.recipes).toEqual([]);
  });

  it("lists removed contracts the ledger still knows", () => {
    const before = installAll();
    const after = catalogOf([{ op: "remove", packId: "reports" }], before);
    const answer = projectActiveSet(source(after, allOn), []);
    expect(answer.unavailable.find((u) => u.id === "reports/view-00@1")).toMatchObject({ alias: "ReportsView00V1", reason: "removed" });
  });

  it("delivers style apart from the library: the shared leaves and each callable component's own", () => {
    const styled = pack("styled", [component("styled/box@1", { style: ["density", "radius"] })]);
    const catalog = catalogOf([{ op: "install", pack: styled }], emptyCatalog(), envFor([styled]));
    const answer = projectActiveSet(source(catalog, { [LIBRARIES_PATH]: ["styled"], [stylePath("density")]: "compact" }), []);
    expect(answer.style.shared.density).toBe("compact");
    expect(answer.style.perComponent["styled/box@1"]).toEqual({ density: "compact", radius: "inherit" });
  });

  it("reports the built-ins' issues", () => {
    const answer = projectActiveSet(source(installAll(), allOn), [{ code: "invalid-pack", message: "broken" }]);
    expect(answer.issues).toEqual([{ code: "invalid-pack", message: "broken" }]);
  });

  it("stays under a quarter of the cap for the 100-installed / 80-callable catalog", () => {
    const answer = projectActiveSet(source(installAll(), allOn), []);
    expect(answer.callable.length + answer.unavailable.length + answer.recipes.length).toBe(100);
    const bytes = new TextEncoder().encode(JSON.stringify(answer)).length;
    console.info(`genui.activeSet for 100 contracts: ${bytes} bytes`);
    expect(bytes).toBeLessThan(ACTIVE_SET_MAX_BYTES / 4);
  });

  it("drops the lists and reports too_large past the cap", () => {
    const answer = projectActiveSet(source(installAll(), allOn), [], 2_000);
    expect(answer).toMatchObject({ callable: [], unavailable: [], recipes: [], issues: [{ code: "too_large" }] });
    expect(ACTIVE_SET_MAX_BYTES).toBe(512 * 1024);
  });
});
