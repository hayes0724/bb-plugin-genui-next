// Local custom definitions through the service: projection onto installed
// contracts, the Custom pack's identity and revision lock, and the definition
// revision (the recipe's version minor), on a real database.
import Database from "better-sqlite3";
import { afterEach, describe, expect, it } from "vitest";
import { appearanceFamilies, appearancePaths } from "../appearance/paths";
import { createAppearanceStore } from "../appearance/store";
import { backgroundCopy } from "../background/legacy-copy";
import { MIGRATIONS } from "../migrations";
import { definitionOf, type CustomDefinition } from "./custom";
import { createCatalogTable } from "./persist";
import type { Pack, PackInput } from "./schema";
import { createGenuiService, type CatalogOutcome, type CustomOutcome, type GenuiService } from "./service";
import { envFor, threePackFixture } from "./test-fixtures";

const core = threePackFixture().find((p) => p.id === "core")!;
const env = envFor([core, threePackFixture().find((p) => p.id === "custom")!]);

const opened: Database.Database[] = [];
afterEach(() => opened.splice(0).forEach((db) => db.close()));

function start(): GenuiService {
  const db = new Database(":memory:");
  opened.push(db);
  for (const statement of MIGRATIONS) db.exec(statement);
  const table = { ...createCatalogTable({ env, builtins: [core] }), builtins: [] };
  const store = createAppearanceStore(db, { paths: appearancePaths, families: appearanceFamilies, copy: backgroundCopy, catalog: table });
  store.start();
  return createGenuiService(db, store, table, {});
}

const status = (overrides: Partial<CustomDefinition> = {}): CustomDefinition => ({
  name: "status",
  alias: "StatusCard",
  purpose: "Show a status.",
  props: [{ name: "heading", type: { type: "string", maxLength: 100 }, optional: false }],
  template: {
    use: "Card",
    props: { title: { input: "heading" }, children: { nodes: [{ use: "core/text@1", props: { label: { value: "Details" } } }] } },
  },
  examples: [{ title: "Basic", props: { heading: "Build" } }],
  ...overrides,
});
/** A compatible edit: one more optional prop, numbered so each edit differs. */
const edited = (n: number, overrides: Partial<CustomDefinition> = {}) =>
  status({
    props: [
      { name: "heading", type: { type: "string", maxLength: 100 }, optional: false },
      ...Array.from({ length: n }, (_, i) => ({ name: `note${i}`, type: { type: "string" as const, maxLength: 100 }, optional: true })),
    ],
    ...overrides,
  });

/** Previews and saves at the head as a person confirming the preview would. */
function save(genui: GenuiService, definition: CustomDefinition): CustomOutcome {
  const shown = genui.previewDefinition(definition, customRevision(genui));
  if (!shown.ok) return shown;
  return genui.saveDefinition(definition, shown.expected.custom ?? null, shown.preview);
}
function remove(genui: GenuiService, contractId: string): CatalogOutcome {
  const shown = genui.previewRemoveDefinition(contractId, customRevision(genui));
  if (!shown.ok) return shown;
  return genui.removeDefinition(contractId, customRevision(genui), shown.preview);
}
const customRevision = (genui: GenuiService) => genui.read().catalog.packs.get("custom")?.revision ?? null;
const stored = (genui: GenuiService, id = "custom/status@1") => genui.read().catalog.contracts.get(id)?.descriptor;
const customPack = (genui: GenuiService) => JSON.parse(JSON.stringify(genui.read().catalog.packs.get("custom"))) as Pack;
const importPack = (genui: GenuiService, pack: PackInput) => genui.changeCatalog([{ op: "install", pack }]);

describe("materializing a definition", () => {
  it("projects aliases onto installed contract IDs and creates the local Custom pack", () => {
    const genui = start();
    expect(save(genui, status())).toMatchObject({ ok: true, changed: true, contractId: "custom/status@1", definitionRevision: 1 });
    expect(stored(genui)).toMatchObject({
      id: "custom/status@1",
      alias: "StatusCard",
      dependencies: ["core/card@1", "core/text@1"],
      implementation: {
        kind: "recipe",
        implementationId: "custom.status",
        version: "1.0.0",
        template: { use: "core/card@1", props: { children: { nodes: [{ use: "core/text@1" }] } } },
      },
    });
    expect(customPack(genui)).toMatchObject({ id: "custom", name: "Custom", owner: "local", revision: 1 });
  });

  it("refuses a use that names nothing installed", () => {
    const genui = start();
    const byAlias = save(genui, status({ template: { use: "Nope", props: {} } }));
    expect(byAlias).toMatchObject({ ok: false, code: "invalid", issues: [{ code: "missing-dependency", path: "definition.template.use" }] });
    const byId = save(genui, status({ template: { use: "core/nope@1", props: {} } }));
    expect(byId).toMatchObject({ ok: false, code: "invalid", issues: [expect.objectContaining({ code: "missing-dependency" })] });
    expect(customRevision(genui)).toBeNull();
  });

  it("refuses a malformed definition with its path", () => {
    const genui = start();
    expect(save(genui, { ...status(), name: "Bad Name" })).toMatchObject({ ok: false, code: "invalid", issues: [{ code: "invalid-pack", path: "definition.name" }] });
  });
});

describe("the definition revision", () => {
  it("rises by one with each compatible edit, keeping the ID and alias", () => {
    const genui = start();
    save(genui, status());
    expect(save(genui, edited(1))).toMatchObject({ ok: true, contractId: "custom/status@1", definitionRevision: 2 });
    expect(save(genui, edited(2))).toMatchObject({ ok: true, definitionRevision: 3 });
    expect(stored(genui)).toMatchObject({ alias: "StatusCard", implementation: { version: "1.2.0" } });
    expect(customPack(genui).revision).toBe(3);
  });

  it("does not move for a re-save of the same content", () => {
    const genui = start();
    save(genui, status());
    expect(save(genui, status())).toMatchObject({ ok: true, changed: false, definitionRevision: 1 });
    expect(customPack(genui).revision).toBe(1);
  });

  it("continues after a removal instead of restarting", () => {
    const genui = start();
    save(genui, status());
    save(genui, edited(1));
    save(genui, edited(2));
    expect(remove(genui, "custom/status@1")).toMatchObject({ ok: true, changed: true });
    expect(stored(genui)).toBeUndefined();
    expect(save(genui, edited(3))).toMatchObject({ ok: true, definitionRevision: 4 });
    expect(stored(genui)).toMatchObject({ implementation: { version: "1.3.0" } });
  });

  it("restores a removed definition saved again unchanged at its revision", () => {
    const genui = start();
    save(genui, status());
    save(genui, edited(1));
    remove(genui, "custom/status@1");
    expect(save(genui, edited(1))).toMatchObject({ ok: true, changed: true, definitionRevision: 2 });
  });

  it("refuses a breaking edit and says to publish a new major with a new alias", () => {
    const genui = start();
    save(genui, edited(1));
    const outcome = save(genui, status({ props: [{ name: "heading", type: { type: "number" }, optional: false }], examples: [{ title: "Basic", props: { heading: 1 } }] }));
    expect(outcome).toMatchObject({
      ok: false,
      code: "invalid",
      issues: expect.arrayContaining([expect.objectContaining({ code: "incompatible-change", message: expect.stringMatching(/new major with a new alias/) })]),
    });
    expect(stored(genui)).toMatchObject({ implementation: { version: "1.0.0" } });
  });

  it("starts a new major at minor 0 beside the old one", () => {
    const genui = start();
    save(genui, edited(1));
    const v2 = status({ major: 2, alias: "StatusCardV2", props: [{ name: "heading", type: { type: "number" }, optional: false }], examples: [{ title: "Basic", props: { heading: 1 } }] });
    // A number prop cannot flow into Card's string title: projection is type-checked.
    expect(save(genui, v2)).toMatchObject({ ok: false, issues: [expect.objectContaining({ code: "invalid-recipe" })] });
    const fine = status({ major: 2, alias: "StatusCardV2" });
    expect(save(genui, fine)).toMatchObject({ ok: true, contractId: "custom/status@2", definitionRevision: 1 });
    expect(stored(genui, "custom/status@2")).toMatchObject({ implementation: { version: "2.0.0" } });
    expect(stored(genui, "custom/status@1")).toBeDefined();
  });

  it("refuses a cycle made through two saves", () => {
    const genui = start();
    save(genui, status({ name: "inner", alias: "Inner", template: { use: "Text", props: { label: { value: "x" } } }, props: [], examples: [{ title: "Basic", props: {} }] }));
    save(genui, status({ name: "outer", alias: "Outer", template: { use: "Inner", props: {} }, props: [], examples: [{ title: "Basic", props: {} }] }));
    const loop = save(genui, status({ name: "inner", alias: "Inner", template: { use: "Outer", props: {} }, props: [], examples: [{ title: "Basic", props: {} }] }));
    expect(loop).toMatchObject({ ok: false, code: "invalid", issues: [expect.objectContaining({ code: "cycle" })] });
  });
});

describe("the Custom pack revision is the lock", () => {
  it("lets only the first of two first saves commit", () => {
    const genui = start();
    const a = genui.previewDefinition(status(), null);
    const b = genui.previewDefinition(status({ name: "other", alias: "Other" }), null);
    if (!a.ok || !b.ok) throw new Error("preview failed");
    expect(genui.saveDefinition(status(), null, a.preview)).toMatchObject({ ok: true });
    expect(genui.saveDefinition(status({ name: "other", alias: "Other" }), null, b.preview)).toMatchObject({
      ok: false,
      code: "conflict",
      reason: "revision",
      packs: [{ id: "custom", expected: null, actual: 1 }],
    });
  });

  it("conflicts when another save moved the pack since the preview", () => {
    const genui = start();
    save(genui, status());
    const shown = genui.previewDefinition(edited(1), 1);
    if (!shown.ok) throw new Error("preview failed");
    save(genui, status({ name: "other", alias: "Other" }));
    expect(genui.saveDefinition(edited(1), 1, shown.preview)).toMatchObject({
      ok: false,
      code: "conflict",
      reason: "revision",
      packs: [{ id: "custom", expected: 1, actual: 2 }],
    });
    expect(stored(genui)).toMatchObject({ implementation: { version: "1.0.0" } });
  });
});

describe("export and import of the Custom pack", () => {
  it("re-imports an export unchanged as a no-op, versions kept", () => {
    const genui = start();
    save(genui, status());
    save(genui, edited(1));
    const exported = customPack(genui);
    expect(importPack(genui, exported)).toMatchObject({ ok: true, changed: false });
    expect(stored(genui)).toMatchObject({ implementation: { version: "1.1.0" } });
  });

  it("refuses a changed recipe whose minor did not rise", () => {
    const genui = start();
    save(genui, status());
    const pack = customPack(genui);
    const d = pack.components[0]!;
    const changed = { ...pack, revision: 2, components: [{ ...d, purpose: "Edited by hand." }] };
    expect(importPack(genui, changed)).toMatchObject({ ok: false, code: "invalid", issues: [{ code: "definition-revision", contractId: "custom/status@1" }] });
    const raised = { ...changed, components: [{ ...changed.components[0]!, implementation: { ...d.implementation, version: "1.1.0" } }] };
    expect(importPack(genui, raised)).toMatchObject({ ok: true, changed: true });
  });

  it("refuses a stale import the head would refuse for its definition revision, rather than offering it as a fresh preview", () => {
    const genui = start();
    save(genui, status());
    const pack = customPack(genui);
    save(genui, status({ name: "other", alias: "Other" }));
    const d = pack.components[0]!;
    const changed = { ...pack, revision: 3, components: [{ ...d, purpose: "Edited by hand." }] };
    expect(genui.changeCatalog([{ op: "install", pack: changed, expected: 1 }])).toMatchObject({
      ok: false,
      code: "invalid",
      issues: [{ code: "definition-revision", contractId: "custom/status@1" }],
    });
  });

  it("holds only recipes to the rule: a native component in custom may change without it", () => {
    const genui = start();
    const fixtureCustom = threePackFixture().find((p) => p.id === "custom")!;
    const custom = { ...fixtureCustom, components: fixtureCustom.components!.slice(0, 2) };
    expect(importPack(genui, custom)).toMatchObject({ ok: true, changed: true });
    const native = custom.components[1]!;
    expect(native.implementation.kind).toBe("native");
    const changed = { ...custom, revision: 2, components: [custom.components[0]!, { ...native, purpose: "Edited, same version." }] };
    expect(importPack(genui, changed)).toMatchObject({ ok: true, changed: true });
  });

  it("refuses an older export while Custom is installed", () => {
    const genui = start();
    save(genui, status());
    const older = customPack(genui);
    save(genui, edited(1));
    expect(importPack(genui, older)).toMatchObject({ ok: false, code: "invalid", issues: [{ code: "invalid-revision", packId: "custom" }] });
  });

  it("after the whole pack is removed, refuses an older export edited since and restores one that was not", () => {
    const genui = start();
    save(genui, status());
    save(genui, status({ name: "other", alias: "Other" }));
    const older = customPack(genui);
    // A compatible edit that adds nothing: compat accepts the older shape, so the minor rule is what refuses it.
    save(genui, status({ purpose: "Show a status, edited." }));
    expect(genui.changeCatalog([{ op: "remove", packId: "custom" }])).toMatchObject({ ok: true });
    expect(importPack(genui, older)).toMatchObject({ ok: false, code: "invalid", issues: [{ code: "definition-revision", contractId: "custom/status@1" }] });
    const untouched = { ...older, components: older.components.filter((d) => d.id === "custom/other@1") };
    expect(importPack(genui, untouched)).toMatchObject({ ok: true, changed: true });
    expect(stored(genui, "custom/other@1")).toMatchObject({ implementation: { version: "1.0.0" } });
  });
});

describe("the definition to edit", () => {
  it("gives back a saved definition with its template's contract IDs, which saves as no change", () => {
    const genui = start();
    expect(save(genui, status({ tags: ["status"], style: ["density"], enabledByDefault: false }))).toMatchObject({ ok: true });
    const before = customPack(genui);
    const definition = definitionOf(stored(genui)!)!;
    expect(definition).toMatchObject({
      name: "status",
      major: 1,
      alias: "StatusCard",
      tags: ["status"],
      style: ["density"],
      enabledByDefault: false,
      template: { use: "core/card@1", props: { title: { input: "heading" }, children: { nodes: [{ use: "core/text@1" }] } } },
    });
    expect(definition).not.toHaveProperty("stateBindings");
    expect(save(genui, definition)).toMatchObject({ ok: true });
    expect(customPack(genui)).toEqual(before);
  });

  it("is an edit that raises the definition revision when it changes", () => {
    const genui = start();
    save(genui, status());
    const definition = definitionOf(stored(genui)!)!;
    expect(save(genui, { ...definition, purpose: "Show a status, edited." })).toMatchObject({ ok: true });
    expect(stored(genui)).toMatchObject({ purpose: "Show a status, edited.", implementation: { version: "1.1.0" } });
  });

  it("is null for a component that is not a custom recipe", () => {
    const genui = start();
    expect(definitionOf(genui.read().catalog.contracts.get("core/card@1")!.descriptor)).toBeNull();
  });
});
