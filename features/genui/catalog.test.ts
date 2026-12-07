import { describe, expect, it } from "vitest";
import {
  applyCatalogChanges,
  createCatalogStore,
  emptyCatalog,
  restoreCatalog,
  type CatalogChange,
  type CatalogEnvironment,
  type CatalogResult,
  type CatalogSnapshot,
} from "./catalog";
import { GENUI_LIMITS, descriptorSchema, type DescriptorInput, type PackInput, type RecipeNode } from "./schema";
import { component, envFor, pack, threePackFixture } from "./test-fixtures";

const install = (p: PackInput): CatalogChange => ({ op: "install", pack: p });
const remove = (packId: string): CatalogChange => ({ op: "remove", packId });

function apply(
  current: CatalogSnapshot,
  changes: CatalogChange[],
  env: CatalogEnvironment = envFor(changes.flatMap((c) => (c.op === "install" ? [c.pack as PackInput] : []))),
): CatalogResult {
  return applyCatalogChanges(current, changes, { expectedRevision: current.revision, env });
}

function ok(result: CatalogResult): CatalogSnapshot {
  if (!result.ok) throw new Error(JSON.stringify(result.issues, null, 2));
  return result.snapshot;
}

function codes(result: CatalogResult): string[] {
  if (result.ok) return [];
  return result.issues.map((issue) => issue.code);
}

/** Asserts a refused change left the previous snapshot in place. */
function refused(before: CatalogSnapshot, result: CatalogResult): string[] {
  expect(result.ok).toBe(false);
  expect(result.snapshot).toBe(before);
  return codes(result);
}

const fixtureEnv = envFor(threePackFixture());
const installed = () => ok(apply(emptyCatalog(), threePackFixture().map(install), fixtureEnv));

describe("an empty catalog", () => {
  it("starts at revision 0 with nothing installed", () => {
    const catalog = emptyCatalog();
    expect(catalog.revision).toBe(0);
    expect(catalog.contracts.size).toBe(0);
    expect(catalog.state).toEqual({ revision: 0, packs: [], ledger: [] });
  });
});

describe("installing the three-pack fixture", () => {
  it("commits 100 unique contracts in one revision", () => {
    const catalog = installed();
    expect(catalog.revision).toBe(1);
    expect([...catalog.packs.keys()]).toEqual(["core", "custom", "reports"]);
    expect(catalog.contracts.size).toBe(100);
    const byPack = (id: string) => [...catalog.contracts.values()].filter((c) => c.packId === id).length;
    expect([byPack("core"), byPack("reports"), byPack("custom")]).toEqual([40, 35, 25]);
  });

  it("counts the alternate Table binding as an implementation, not a contract", () => {
    const table = installed().contracts.get("core/table@1")!;
    expect(table.alias).toBe("Table");
    expect(table.implementations.map((i) => [i.implementationId, i.packId, i.canonical])).toEqual([
      ["core.table", "core", true],
      ["reports.table", "reports", false],
    ]);
    expect(table.implementations[1]).toMatchObject({ kind: "native", rendererKey: "reports.table", version: "2.1.0" });
  });

  it("indexes aliases and compiles each signature", () => {
    const catalog = installed();
    expect(catalog.aliases.get("Card")).toBe("core/card@1");
    expect(catalog.aliases.size).toBe(100);
    expect(catalog.contracts.get("core/card@1")!.signature.text).toBe("Card(title: string, children?: Component[])");
    expect(catalog.contracts.get("custom/status-card@1")!.implementations[0]!.kind).toBe("recipe");
  });

  it("freezes the snapshot, its lookups and their entries", () => {
    const catalog = installed();
    expect(Object.isFrozen(catalog)).toBe(true);
    expect(Object.isFrozen(catalog.state)).toBe(true);
    expect(Object.isFrozen(catalog.state.packs[0]!.components[0]!.props)).toBe(true);
    for (const lookup of [catalog.packs, catalog.contracts, catalog.aliases, catalog.ledger]) {
      const loose = lookup as unknown as Record<string, unknown>;
      expect([loose.set, loose.delete, loose.clear]).toEqual([undefined, undefined, undefined]);
      expect(lookup instanceof Map).toBe(false);
      expect(Object.isFrozen(lookup)).toBe(true);
    }
    const table = catalog.contracts.get("core/table@1")!;
    expect(() => ((table as { alias: string }).alias = "Other")).toThrow(TypeError);
    expect(() => (table.implementations as unknown[]).push({})).toThrow(TypeError);
    expect(() => ((catalog.ledger.get("core/card@1") as { alias: string }).alias = "Other")).toThrow(TypeError);
    expect(Object.isFrozen(table.signature.params[0])).toBe(true);
    expect(catalog.aliases.get("Table")).toBe("core/table@1");
    expect(catalog.contracts.size).toBe(100);
  });
});

describe("revisions", () => {
  it("refuses a change prepared against an older revision", () => {
    const catalog = installed();
    const result = applyCatalogChanges(catalog, [remove("custom")], { expectedRevision: 0, env: fixtureEnv });
    expect(refused(catalog, result)).toEqual(["stale-revision"]);
  });

  it("does not advance for a change that leaves the catalog as it was", () => {
    const catalog = installed();
    const result = apply(catalog, [install(threePackFixture()[0]!)], fixtureEnv);
    expect(result.ok && result.changed).toBe(false);
    expect(result.snapshot).toBe(catalog);
  });

  it("refuses a lower pack revision or changed content under the same revision", () => {
    const v2 = pack("core", [component("core/a@1")], { revision: 2 });
    const catalog = ok(apply(emptyCatalog(), [install(v2)]));
    expect(refused(catalog, apply(catalog, [install({ ...v2, revision: 1 })]))).toEqual(["invalid-revision"]);
    expect(refused(catalog, apply(catalog, [install({ ...v2, version: "1.0.1" })]))).toEqual(["invalid-revision"]);
  });

  it("compares the final pack with the committed one, however the batch spells it", () => {
    const v3 = pack("core", [component("core/a@1")], { revision: 3 });
    const catalog = ok(apply(emptyCatalog(), [install(v3)]));
    const older = { ...v3, revision: 2, version: "0.9.0" };
    expect(refused(catalog, apply(catalog, [remove("core"), install(older)]))).toEqual(["invalid-revision"]);
    expect(refused(catalog, apply(catalog, [install(older), remove("core"), install(older)]))).toEqual(["invalid-revision"]);
    const same = apply(catalog, [remove("core"), install(v3)]);
    expect(same.ok && same.changed).toBe(false);
    expect(same.snapshot).toBe(catalog);
    const newer = ok(apply(catalog, [remove("core"), install({ ...v3, revision: 4, version: "1.1.0" })]));
    expect(newer.revision).toBe(2);
  });

  it("refuses removing a pack that is not installed", () => {
    expect(refused(emptyCatalog(), apply(emptyCatalog(), [remove("nope")]))).toEqual(["unknown-pack"]);
  });

  it("refuses a pack that needs a newer engine", () => {
    const p = pack("core", [component("core/a@1")], { minEngineVersion: "1.2.1" });
    expect(refused(emptyCatalog(), apply(emptyCatalog(), [install(p)]))).toEqual(["engine-too-old"]);
    expect(apply(emptyCatalog(), [install({ ...p, minEngineVersion: "1.2.0" })]).ok).toBe(true);
  });

  it("reports pack format problems with the pack's position in the change", () => {
    const result = apply(emptyCatalog(), [install(pack("core", [])), { op: "install", pack: { id: "x" } }]);
    expect(new Set(codes(result))).toEqual(new Set(["invalid-pack"]));
    expect(!result.ok && result.issues.every((i) => i.path!.startsWith("changes[1].pack"))).toBe(true);
  });
});

describe("identity", () => {
  it("refuses an alias claimed by two installed packs, even one turned off by default", () => {
    const catalog = installed();
    const clash = pack("extra", [component("extra/card@1", { alias: "Card" })], { enabledByDefault: false });
    const result = apply(catalog, [install(clash)], envFor([...threePackFixture(), clash]));
    expect(refused(catalog, result)).toEqual(["duplicate-alias"]);
    expect(!result.ok && result.issues[0]).toMatchObject({ packId: "extra", contractId: "extra/card@1" });
  });

  it("refuses two packs in one change that claim the same alias", () => {
    const a = pack("a", [component("a/x@1", { alias: "X" })]);
    const b = pack("b", [component("b/x@1", { alias: "X" })]);
    expect(refused(emptyCatalog(), apply(emptyCatalog(), [install(a), install(b)]))).toEqual(["duplicate-alias"]);
  });

  it("never rebinds an alias to a different contract, even after its pack is removed", () => {
    const a = pack("a", [component("a/x@1", { alias: "X" })]);
    let catalog = ok(apply(emptyCatalog(), [install(a)]));
    catalog = ok(apply(catalog, [remove("a")]));
    expect(catalog.aliases.has("X")).toBe(false);
    expect(catalog.ledger.get("a/x@1")).toMatchObject({ alias: "X", packId: "a", installed: false });
    const b = pack("b", [component("b/x@1", { alias: "X" })]);
    expect(refused(catalog, apply(catalog, [install(b)]))).toEqual(["alias-rebound"]);
  });

  it("never gives a known contract a new alias", () => {
    const a = pack("a", [component("a/x@1", { alias: "X" })]);
    const catalog = ok(apply(emptyCatalog(), [install(a)]));
    const renamed = pack("a", [component("a/x@1", { alias: "Y" })], { revision: 2 });
    expect(refused(catalog, apply(catalog, [install(renamed)]))).toEqual(["alias-changed"]);
  });

  it("refuses the same implementation ID twice for one contract", () => {
    const core = pack("core", [component("core/t@1")]);
    const alt = pack("alt", [], {
      bindings: [{ contractId: "core/t@1", implementationId: "core.t", rendererKey: "alt.t", version: "1.0.0" }],
    });
    const result = apply(emptyCatalog(), [install(core), install(alt)]);
    expect(refused(emptyCatalog(), result)).toEqual(["duplicate-implementation"]);
  });
});

describe("compatibility", () => {
  const metric = (props: DescriptorInput["props"], revision: number) =>
    pack("core", [component("core/metric@1", { alias: "Metric", props })], { revision });
  const label = { name: "label", type: { type: "string" as const, maxLength: 200 }, optional: false };
  const unit = { name: "unit", type: { type: "string" as const, maxLength: 8 } };

  it("keeps the alias when an update adds a trailing optional prop", () => {
    const catalog = ok(apply(emptyCatalog(), [install(metric([label], 1))]));
    const next = ok(apply(catalog, [install(metric([label, { ...unit, optional: true }], 2))]));
    expect(next.revision).toBe(2);
    expect(next.aliases.get("Metric")).toBe("core/metric@1");
    expect(next.contracts.get("core/metric@1")!.signature.params.map((p) => p.name)).toEqual(["label", "unit"]);
  });

  it("refuses an incompatible update and keeps the last good revision", () => {
    const store = createCatalogStore(envFor([metric([label], 1)]));
    expect(store.apply([install(metric([label], 1))], 0).ok).toBe(true);
    const good = store.current();
    const result = store.apply([install(metric([label, { ...unit, optional: false }], 2))], good.revision);
    expect(codes(result)).toContain("incompatible-change");
    expect(store.current()).toBe(good);
    expect(store.current().state.packs[0]!.revision).toBe(1);
  });

  it("checks a reinstall against the last committed contract", () => {
    let catalog = ok(apply(emptyCatalog(), [install(metric([label, { ...unit, optional: true }], 1))]));
    catalog = ok(apply(catalog, [remove("core")]));
    expect(refused(catalog, apply(catalog, [install(metric([label], 2))]))).toEqual(["incompatible-change"]);
    const restored = ok(apply(catalog, [install(metric([label, { ...unit, optional: true }], 2))]));
    expect(restored.ledger.get("core/metric@1")!.installed).toBe(true);
  });

  it("accepts a new major beside the old one under a new alias", () => {
    let catalog = ok(apply(emptyCatalog(), [install(metric([label], 1))]));
    const v2 = pack(
      "core",
      [component("core/metric@2", { alias: "MetricV2", props: [{ ...unit, optional: false }, label], examples: [{ title: "x", props: { unit: "s", label: "a" } }] })],
      { revision: 2 },
    );
    catalog = ok(apply(catalog, [install(v2)]));
    expect([...catalog.aliases]).toEqual([["MetricV2", "core/metric@2"]]);
    expect(catalog.ledger.get("core/metric@1")).toMatchObject({ alias: "Metric", installed: false });
  });
});

describe("chains of revisions", () => {
  type Payload = NonNullable<DescriptorInput["actions"]>[number]["payload"];
  const tag = (type: { type: "enum"; values: string[] } | { type: "string"; maxLength: number }, optional = true) => ({
    name: "tag",
    type,
    optional,
  });
  const nested = (values: string[]) => ({
    name: "meta",
    type: { type: "object" as const, fields: [{ name: "kind", type: { type: "enum" as const, values }, optional: true }] },
    optional: true,
  });
  const revision = (payload: Payload, revision: number) =>
    pack("core", [component("core/a@1", { alias: "A", actions: [{ name: "go", payload }] })], { revision, minEngineVersion: "1.2.0" });
  const env = envFor([revision([], 1)]);
  const step = (from: CatalogSnapshot, payload: Payload, rev: number, reinstall: boolean) =>
    apply(from, reinstall ? [remove("core"), install(revision(payload, rev))] : [install(revision(payload, rev))], env);

  const variants: Payload[] = [
    [],
    [tag({ type: "enum", values: ["a"] })],
    [tag({ type: "enum", values: ["a"] }, false)],
    [tag({ type: "string", maxLength: 9 })],
    [tag({ type: "enum", values: ["a", "b"] })],
    [nested(["a"])],
    [nested(["a", "b"])],
    [nested([])].map((f) => ({ ...f, type: { type: "object" as const, fields: [{ name: "other", type: { type: "boolean" as const }, optional: true }] } })),
  ];

  it("refuses the reported chain: an optional payload field dropped, then returned as another type", () => {
    const rev1 = ok(apply(emptyCatalog(), [install(revision([tag({ type: "enum", values: ["a"] })], 1))], env));
    expect(codes(step(rev1, [], 2, false))).toEqual(["incompatible-change"]);
    expect(codes(step(rev1, [tag({ type: "string", maxLength: 9 })], 2, false))).toEqual(["incompatible-change"]);
  });

  it.each([false, true])("accepts a chain only when the direct update is accepted (reinstall between steps: %s)", (reinstall) => {
    const starts = variants.map((payload) => ok(apply(emptyCatalog(), [install(revision(payload, 1))], env)));
    const direct = starts.map((from) => variants.map((c) => step(from, c, 3, reinstall).ok));
    const broken: string[] = [];
    let accepted = 0;
    variants.forEach((a, i) => {
      variants.forEach((b) => {
        const middle = step(starts[i]!, b, 2, reinstall);
        if (!middle.ok) return;
        variants.forEach((c, k) => {
          if (!step(middle.snapshot, c, 3, reinstall).ok) return;
          accepted++;
          if (!direct[i]![k]) broken.push(JSON.stringify([a, b, c]));
        });
      });
    });
    expect(broken).toEqual([]);
    expect(accepted).toBeGreaterThan(10);
  });
});

describe("dependencies", () => {
  it("refuses a cycle across packs and names it", () => {
    const a = pack("a", [component("a/x@1", { dependencies: ["b/y@1"] })]);
    const b = pack("b", [component("b/y@1", { dependencies: ["a/x@1"] })]);
    const result = apply(emptyCatalog(), [install(a), install(b)]);
    expect(refused(emptyCatalog(), result)).toEqual(["cycle"]);
    expect(!result.ok && result.issues[0]!.message).toContain("a/x@1 → b/y@1 → a/x@1");
  });

  it("refuses a missing dependency", () => {
    const a = pack("a", [component("a/x@1", { dependencies: ["b/y@1"] })]);
    expect(refused(emptyCatalog(), apply(emptyCatalog(), [install(a)]))).toEqual(["missing-dependency"]);
  });

  it("refuses removing a pack others depend on unless they go in the same change", () => {
    const catalog = installed();
    expect(refused(catalog, apply(catalog, [remove("core")], fixtureEnv))).toEqual(
      expect.arrayContaining(["missing-dependency"]),
    );
    const result = apply(catalog, [remove("core"), remove("custom"), remove("reports")], fixtureEnv);
    expect(ok(result).contracts.size).toBe(0);
  });

  it("refuses a binding whose contract is not installed", () => {
    const alt = pack("alt", [], {
      bindings: [{ contractId: "core/t@1", implementationId: "alt.t", rendererKey: "alt.t", version: "1.0.0" }],
    });
    expect(refused(emptyCatalog(), apply(emptyCatalog(), [install(alt)]))).toEqual(["missing-dependency"]);
  });
});

describe("native renderer keys", () => {
  it("refuses a component or binding whose renderer this engine does not ship", () => {
    const catalog = installed();
    const unknownComponent = pack("extra", [component("extra/x@1")]);
    expect(refused(catalog, apply(catalog, [install(unknownComponent)], fixtureEnv))).toEqual(["unknown-native-key"]);
    const unknownBinding = pack("extra", [], {
      bindings: [{ contractId: "core/table@1", implementationId: "extra.table", rendererKey: "extra.table", version: "1.0.0" }],
    });
    expect(refused(catalog, apply(catalog, [install(unknownBinding)], fixtureEnv))).toEqual(["unknown-native-key"]);
  });
});

describe("examples", () => {
  const base = pack("core", [component("core/text@1", { alias: "Text" })]);
  const withExample = (props: Record<string, unknown>, dependencies: string[] = []) =>
    pack("box", [
      component("box/box@1", {
        props: [
          { name: "title", type: { type: "string", maxLength: 5 }, optional: false },
          { name: "children", type: { type: "slot", multiple: true, maxItems: 40 }, optional: true },
        ],
        dependencies,
        examples: [{ title: "x", props: props as never }],
      }),
    ]);

  it("validates example values against the contract", () => {
    expect(codes(apply(emptyCatalog(), [install(withExample({ title: "toolong" }))]))).toEqual(["invalid-example"]);
    expect(codes(apply(emptyCatalog(), [install(withExample({}))]))).toEqual(["invalid-example"]);
    expect(codes(apply(emptyCatalog(), [install(withExample({ title: "ok", extra: 1 }))]))).toEqual(["invalid-example"]);
  });

  it("lets example children use only the same pack or declared dependencies", () => {
    const child = { use: "core/text@1", props: { label: "hi" } };
    expect(codes(apply(emptyCatalog(), [install(base), install(withExample({ title: "a", children: [child] }))]))).toEqual([
      "invalid-example",
    ]);
    expect(
      apply(emptyCatalog(), [install(base), install(withExample({ title: "a", children: [child] }, ["core/text@1"]))]).ok,
    ).toBe(true);
    const badChild = { use: "core/text@1", props: { label: 3 } };
    expect(
      codes(apply(emptyCatalog(), [install(base), install(withExample({ title: "a", children: [badChild] }, ["core/text@1"]))])),
    ).toEqual(["invalid-example"]);
  });

  it("bounds example nodes at the published limit", () => {
    const children = (n: number) => Array.from({ length: n }, () => ({ use: "core/text@1", props: { label: "a" } }));
    const at = GENUI_LIMITS.maxExampleNodes - 1; // the example's own root counts
    expect(
      apply(emptyCatalog(), [install(base), install(withExample({ title: "a", children: children(at) }, ["core/text@1"]))]).ok,
    ).toBe(true);
    expect(
      codes(apply(emptyCatalog(), [install(base), install(withExample({ title: "a", children: children(at + 1) }, ["core/text@1"]))])),
    ).toEqual(["invalid-example"]);
  });
});

describe("recipes", () => {
  const core = threePackFixture()[0]!;
  const recipePack = (template: unknown, props: DescriptorInput["props"] = [
    { name: "heading", type: { type: "string", maxLength: 100 }, optional: false },
  ]) =>
    pack("custom", [
      component("custom/r@1", {
        props,
        dependencies: ["core/card@1", "core/text@1"],
        implementation: { kind: "recipe", implementationId: "custom.r", version: "1.0.0", template: template as never },
        examples: [{ title: "x", props: { heading: "a" } }],
      }),
    ]);
  const run = (p: PackInput) => apply(emptyCatalog(), [install(core), install(p)], envFor([core]));

  it("accepts a projection whose type fits the target", () => {
    expect(run(recipePack({ use: "core/card@1", props: { title: { input: "heading" } } })).ok).toBe(true);
  });

  it("refuses a projection that does not fit, a missing required prop and unknown props", () => {
    const long = [{ name: "heading", type: { type: "string" as const, maxLength: 500 }, optional: false }];
    expect(codes(run(recipePack({ use: "core/card@1", props: { title: { input: "heading" } } }, long)))).toEqual([
      "invalid-recipe",
    ]);
    const optional = [{ name: "heading", type: { type: "string" as const, maxLength: 100 }, optional: true }];
    expect(codes(run(recipePack({ use: "core/card@1", props: { title: { input: "heading" } } }, optional)))).toEqual([
      "invalid-recipe",
    ]);
    expect(codes(run(recipePack({ use: "core/card@1", props: {} })))).toEqual(["invalid-recipe"]);
    expect(
      codes(run(recipePack({ use: "core/card@1", props: { title: { input: "heading" }, nope: { value: 1 } } }))),
    ).toEqual(["invalid-recipe"]);
  });

  it("checks literals and child nodes against the target", () => {
    expect(codes(run(recipePack({ use: "core/card@1", props: { title: { value: 7 } } })))).toEqual(["invalid-recipe"]);
    expect(
      codes(run(recipePack({ use: "core/card@1", props: { title: { nodes: [{ use: "core/text@1", props: {} }] } } }))),
    ).toEqual(["invalid-recipe"]);
    expect(
      codes(
        run(
          recipePack({
            use: "core/card@1",
            props: { title: { input: "heading" }, children: { nodes: [{ use: "core/text@1", props: {} }] } },
          }),
        ),
      ),
    ).toEqual(["invalid-recipe"]);
  });
});

describe("expanded recipe bounds", () => {
  const box = (children: RecipeNode[] = []): RecipeNode =>
    children.length ? { use: "lib/box@1", props: { child: { nodes: children } } } : { use: "lib/box@1", props: {} };
  const use = (id: string, props: RecipeNode["props"] = {}): RecipeNode => ({ use: id, props });
  const boxContract = component("lib/box@1", {
    props: [{ name: "child", type: { type: "slot", multiple: true, maxItems: 100 }, optional: true }],
    examples: [{ title: "Empty", props: {} }],
  });
  const recipe = (id: string, template: RecipeNode, dependencies: string[], props: DescriptorInput["props"] = []) =>
    component(id, {
      props,
      dependencies,
      implementation: { kind: "recipe", implementationId: id.replace(/[/@]/g, "."), version: "1.0.0", template },
      examples: [{ title: "Empty", props: {} }],
    });
  const lib = (...components: DescriptorInput[]) => pack("lib", [boxContract, ...components]);
  const run = (p: PackInput) => apply(emptyCatalog(), [install(p)]);
  // Nine nodes: a box holding eight boxes.
  const nine = recipe("lib/nine@1", box(Array.from({ length: 8 }, () => box())), ["lib/box@1"]);
  const outer = (children: RecipeNode[]) => recipe("lib/outer@1", box(children), ["lib/box@1", "lib/nine@1"]);
  const nines = (k: number) => Array.from({ length: k }, () => use("lib/nine@1"));

  it("counts every expanded node of nested recipes, repeated references included", () => {
    expect(GENUI_LIMITS.maxRecipeNodes).toBe(64);
    expect(run(lib(nine, outer(nines(7)))).ok).toBe(true); // 1 + 7 × 9 = 64
    expect(codes(run(lib(nine, outer([...nines(7), box()]))))).toEqual(["invalid-recipe"]); // 65
    const result = run(lib(nine, outer(nines(8)))); // 73, each template alone well under the bound
    expect(codes(result)).toEqual(["invalid-recipe"]);
    expect(!result.ok && result.issues[0]).toMatchObject({ contractId: "lib/outer@1" });
    expect(!result.ok && result.issues[0]!.message).toContain("73");
  });

  it("measures expanded depth through nested recipes", () => {
    const chain = (depth: number, leaf?: RecipeNode): RecipeNode =>
      depth === 0 ? leaf! : depth === 1 && !leaf ? box() : box([chain(depth - 1, leaf)]);
    const deep4 = recipe("lib/deep4@1", chain(4), ["lib/box@1"]);
    const over = (boxes: number) => recipe("lib/over@1", chain(boxes, use("lib/deep4@1")), ["lib/box@1", "lib/deep4@1"]);
    expect(run(lib(deep4, over(GENUI_LIMITS.maxRecipeDepth - 4))).ok).toBe(true);
    expect(codes(run(lib(deep4, over(GENUI_LIMITS.maxRecipeDepth - 3))))).toEqual(["invalid-recipe"]);
  });

  it("counts a projected slot once per placement, and multiplies what fills it", () => {
    const content = { name: "content", type: { type: "slot" as const, multiple: true, maxItems: 40 }, optional: true };
    // Places its content twice: three boxes plus two placements.
    const twice = recipe(
      "lib/twice@1",
      box([
        { use: "lib/box@1", props: { child: { input: "content" } } },
        { use: "lib/box@1", props: { child: { input: "content" } } },
      ]),
      ["lib/box@1"],
      [content],
    );
    const fill = (n: number) =>
      recipe("lib/fill@1", box([use("lib/twice@1", { content: { nodes: Array.from({ length: n }, () => box()) } })]), [
        "lib/box@1",
        "lib/twice@1",
      ]);
    expect(run(lib(twice, fill(30))).ok).toBe(true); // 1 + 3 + 2 × 30 = 64
    expect(codes(run(lib(twice, fill(31))))).toEqual(["invalid-recipe"]); // 66

    // A recipe passing its own slot on counts the inner placements as its own.
    const relay = (copies: number) =>
      recipe(
        "lib/relay@1",
        box(Array.from({ length: copies }, () => use("lib/twice@1", { content: { input: "content" } }))),
        ["lib/box@1", "lib/twice@1"],
        [content],
      );
    expect(run(lib(twice, relay(12))).ok).toBe(true); // 1 + 12 × 3 + 12 × 2 placements = 61
    expect(codes(run(lib(twice, relay(13))))).toEqual(["invalid-recipe"]); // 66
  });
});

describe("restoring from plain state", () => {
  it("round-trips through JSON with the same revision, contracts, bindings and ledger", () => {
    let catalog = installed();
    catalog = ok(apply(catalog, [remove("custom")], fixtureEnv));
    const restored = ok(restoreCatalog(JSON.parse(JSON.stringify(catalog.state)), fixtureEnv));
    expect(restored.revision).toBe(2);
    expect([...restored.contracts.keys()]).toEqual([...catalog.contracts.keys()]);
    expect(restored.contracts.get("core/table@1")!.implementations).toHaveLength(2);
    expect(restored.ledger.get("custom/status-card@1")!.installed).toBe(false);
    expect(restored.state).toEqual(catalog.state);
  });

  it("treats an identical reinstall after a restore as no change, explicit undefined optionals included", () => {
    const written = pack("core", [
      component("core/a@1", {
        props: [{ name: "label", type: { type: "string", maxLength: 200 }, optional: false, description: undefined }],
        stateBindings: undefined,
      }),
    ]);
    const env = envFor([written]);
    const catalog = ok(apply(emptyCatalog(), [install(written)], env));
    const restored = ok(restoreCatalog(JSON.parse(JSON.stringify(catalog.state)), env));
    for (const from of [catalog, restored]) {
      const result = applyCatalogChanges(from, [install(written)], { expectedRevision: from.revision, env });
      expect(result.ok && result.changed).toBe(false);
      expect(result.snapshot).toBe(from);
    }
    expect(Object.hasOwn(catalog.state.packs[0]!.components[0]!.props[0]!, "description")).toBe(false);
  });

  it("refuses ledger records that contradict their descriptors or each other", () => {
    const a = pack("a", [component("a/x@1", { alias: "X" })]);
    let catalog = ok(apply(emptyCatalog(), [install(a)]));
    catalog = ok(apply(catalog, [remove("a")]));
    const env = envFor([a]);
    const saved = () => JSON.parse(JSON.stringify(catalog.state));

    // The removed contract's alias edited on its own, freeing X for another contract.
    const freed = saved();
    freed.ledger[0].alias = "Z";
    expect(codes(restoreCatalog(freed, env))).toEqual(["invalid-state"]);

    const wrongPack = saved();
    wrongPack.ledger[0].packId = "b";
    expect(codes(restoreCatalog(wrongPack, env))).toEqual(["invalid-state"]);

    const wrongId = saved();
    wrongId.ledger[0].contractId = "a/y@1";
    expect(codes(restoreCatalog(wrongId, env))).toEqual(["invalid-state"]);

    const duplicateId = saved();
    duplicateId.ledger.push(duplicateId.ledger[0]);
    expect(codes(restoreCatalog(duplicateId, env))).toEqual(["invalid-state"]);

    const duplicateAlias = saved();
    const other = descriptorSchema.parse(component("a/y@1", { alias: "X" }));
    duplicateAlias.ledger.push({ contractId: "a/y@1", alias: "X", packId: "a", descriptor: other });
    expect(codes(restoreCatalog(duplicateAlias, env))).toEqual(["invalid-state"]);

    // The untouched state restores, and X still cannot name another contract.
    const restored = ok(restoreCatalog(saved(), env));
    const b = pack("b", [component("b/x@1", { alias: "X" })]);
    expect(codes(applyCatalogChanges(restored, [install(b)], { expectedRevision: restored.revision, env: envFor([b]) }))).toEqual([
      "alias-rebound",
    ]);
  });

  it("refuses state that is malformed", () => {
    expect(new Set(codes(restoreCatalog({ revision: "x" }, fixtureEnv)))).toEqual(new Set(["invalid-state"]));
  });
});

describe("when the engine cannot serve a pack", () => {
  const without = (...keys: string[]): CatalogEnvironment => ({
    ...fixtureEnv,
    nativeRenderers: new Set([...fixtureEnv.nativeRenderers].filter((k) => !keys.includes(k))),
  });
  const saved = () => JSON.parse(JSON.stringify(installed().state));

  it("marks only a binding unavailable when its renderer is gone, and keeps the canonical implementation", () => {
    const restored = ok(restoreCatalog(saved(), without("reports.table")));
    const table = restored.contracts.get("core/table@1")!;
    expect(table.available).toBe(true);
    expect(table.implementations.map((i) => [i.implementationId, i.available])).toEqual([
      ["core.table", true],
      ["reports.table", false],
    ]);
    expect(restored.unavailablePacks.size).toBe(0);
  });

  it("marks a pack unavailable when a canonical renderer is gone, with everything that depends on it", () => {
    const restored = ok(restoreCatalog(saved(), without("core.text")));
    expect([...restored.unavailablePacks.keys()]).toEqual(["core"]);
    expect(restored.unavailablePacks.get("core")).toContain("core.text");
    const unavailable = [...restored.contracts.values()].filter((c) => !c.available).map((c) => c.id);
    // All of Core, the Custom recipe built from it, and nothing else.
    expect(unavailable).toHaveLength(41);
    expect(unavailable).toContain("custom/status-card@1");
    expect(restored.contracts.get("custom/status-card@1")!.unavailableReason).toContain("core/card@1");
    expect(restored.contracts.get("reports/view-00@1")!.available).toBe(true);
    // Still installed: IDs and aliases stay reserved and the ledger is kept.
    expect(restored.contracts.size).toBe(100);
    expect(restored.aliases.get("Card")).toBe("core/card@1");
    expect(restored.state).toEqual(installed().state);
  });

  it("marks a pack that needs a newer engine unavailable on restore", () => {
    const state = saved();
    state.packs.find((p: { id: string }) => p.id === "reports").minEngineVersion = "9.0.0";
    const restored = ok(restoreCatalog(state, fixtureEnv));
    expect(restored.unavailablePacks.get("reports")).toContain("9.0.0");
    expect(restored.contracts.get("reports/view-00@1")!.available).toBe(false);
    expect(restored.contracts.get("core/table@1")!.implementations[1]!.available).toBe(false);
  });

  it("commits unrelated changes, refuses an update that still needs the missing renderer, and lets the pack go", () => {
    const env = without("core.text");
    const restored = ok(restoreCatalog(saved(), env));
    const extra = pack("extra", [component("extra/x@1")]);
    const withExtra = { ...env, nativeRenderers: new Set([...env.nativeRenderers, "extra.x"]) };
    const added = ok(applyCatalogChanges(restored, [install(extra)], { expectedRevision: restored.revision, env: withExtra }));
    expect(added.contracts.get("extra/x@1")!.available).toBe(true);
    expect(added.unavailablePacks.has("core")).toBe(true);

    const core = threePackFixture()[0]!;
    const update = applyCatalogChanges(added, [install({ ...core, revision: 2, version: "1.0.1" })], {
      expectedRevision: added.revision,
      env: withExtra,
    });
    expect(codes(update)).toEqual(["unknown-native-key"]);

    const removed = applyCatalogChanges(added, [remove("custom"), remove("reports"), remove("core")], {
      expectedRevision: added.revision,
      env: withExtra,
    });
    expect(ok(removed).unavailablePacks.size).toBe(0);
  });

  it("makes the pack available again once the renderer is back, with no edit", () => {
    const state = saved();
    expect(ok(restoreCatalog(state, without("core.text"))).unavailablePacks.size).toBe(1);
    const back = ok(restoreCatalog(state, fixtureEnv));
    expect(back.unavailablePacks.size).toBe(0);
    expect([...back.contracts.values()].every((c) => c.available)).toBe(true);
  });
});

describe("the catalog store", () => {
  it("advances on success, keeps the last good snapshot on failure and refuses stale writes", () => {
    const store = createCatalogStore(fixtureEnv);
    const [core, reports] = threePackFixture();
    expect(store.apply([install(core!)], 0).ok).toBe(true);
    const good = store.current();
    expect(good.revision).toBe(1);
    expect(codes(store.apply([install(reports!)], 0))).toEqual(["stale-revision"]);
    expect(codes(store.apply([remove("nope")], 1))).toEqual(["unknown-pack"]);
    expect(store.current()).toBe(good);
    expect(store.apply([install(reports!)], 1).ok).toBe(true);
    expect(store.current().revision).toBe(2);
  });
});
