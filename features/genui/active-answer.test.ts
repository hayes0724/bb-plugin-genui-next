// genui.activeSet: the active set projected for rendering fences. Signatures
// only, every installed contract that is not callable with its reason, the
// resolved style apart from the library, and a size cap.
import { describe, expect, it } from "vitest";
import { ACTIVE_SET_MAX_BYTES, activeSetAnswerSchema, projectActiveSet, type AnswerSource } from "./active-answer";
import { resolveActiveSet } from "./active-set";
import { applyCatalogChanges, emptyCatalog, restoreCatalog, type CatalogSnapshot } from "./catalog";
import { componentPath, LIBRARIES_PATH, stylePath } from "./paths";
import { selectionFromValues } from "./selection";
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

  it("lists a callable recipe as unavailable until custom components render", () => {
    const values = { ...allOn };
    const answer = projectActiveSet(source(installAll(), values), []);
    expect(answer.callable.map((c) => c.id)).not.toContain("custom/status-card@1");
    expect(answer.unavailable.find((u) => u.id === "custom/status-card@1")).toMatchObject({ reason: "recipe" });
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
    expect(answer.callable.length + answer.unavailable.length).toBe(100);
    const bytes = new TextEncoder().encode(JSON.stringify(answer)).length;
    console.info(`genui.activeSet for 100 contracts: ${bytes} bytes`);
    expect(bytes).toBeLessThan(ACTIVE_SET_MAX_BYTES / 4);
  });

  it("drops the lists and reports too_large past the cap", () => {
    const answer = projectActiveSet(source(installAll(), allOn), [], 2_000);
    expect(answer).toMatchObject({ callable: [], unavailable: [], issues: [{ code: "too_large" }] });
    expect(ACTIVE_SET_MAX_BYTES).toBe(512 * 1024);
  });
});
