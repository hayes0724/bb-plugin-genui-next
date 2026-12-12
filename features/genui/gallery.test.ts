// The example gallery's projection over a real store and service: each
// example's state from the components it needs (its root, the components its
// slots use and their dependencies), the blockers that keep it from the
// actual active set, identity that survives reordering and rebinding,
// categories and suggested files, and answers that name the revision they
// were read at.
import Database from "better-sqlite3";
import { afterEach, describe, expect, it } from "vitest";
import { appearanceFamilies, appearancePaths } from "../appearance/paths";
import { createAppearanceStore } from "../appearance/store";
import { backgroundCopy } from "../background/legacy-copy";
import { MIGRATIONS } from "../migrations";
import { projectActiveSet } from "./active-answer";
import { writeExample } from "./agent/examples";
import type { CatalogEnvironment, CatalogSnapshot } from "./catalog";
import { categoryOf, galleryExamples, galleryIndex, suggestedFiles } from "./gallery";
import { galleryExamplesAnswerSchema, galleryIndexAnswerSchema, isCurrentExamples, type GalleryComponent, type GalleryExamplesAnswer } from "./gallery-model";
import { galleryHandlers } from "./gallery-rpc";
import { bindingPath, componentPath, LIBRARIES_PATH } from "./paths";
import { createCatalogTable } from "./persist";
import type { DescriptorInput, Example, PackInput } from "./schema";
import { createGenuiService, type GenuiService, type GenuiView } from "./service";
import { component, envFor, pack } from "./test-fixtures";

const CARD = "demo/card@1";
const TEXT = "demo/text@1";
const BADGE = "demo/badge@1";
const TABLE = "demo/table@1";

const cardProps: DescriptorInput["props"] = [
  { name: "title", type: { type: "string", maxLength: 120 }, optional: false },
  { name: "children", type: { type: "slot", multiple: true, maxItems: 8 }, optional: true },
];
const tableProps: DescriptorInput["props"] = [{ name: "columns", type: { type: "array", items: { type: "string", maxLength: 60 }, maxItems: 12 }, optional: false }];

const WITH_TEXT: Example = { title: "With text", props: { title: "Status", children: [{ use: TEXT, props: { label: "All good." } }] } };
const EMPTY: Example = { title: "Empty", props: { title: "Nothing yet", children: [] } };
const WITH_BADGE: Example = { title: "With a badge", props: { title: "Release", children: [{ use: BADGE, props: { label: "New" } }] } };

const TABLE_EXAMPLES: Example[] = [
  { title: "Alpha", props: { columns: ["a"] } },
  { title: "Beta", props: { columns: ["b"] } },
  { title: "Same", props: { columns: ["x"] } },
  { title: "Same", props: { columns: ["y"] } },
];

function demo(examples: Example[] = [WITH_TEXT, EMPTY], revision = 1, tableExamples: Example[] = TABLE_EXAMPLES, extra: DescriptorInput[] = []): PackInput {
  return pack(
    "demo",
    [
      component(CARD, { props: cardProps, examples, tags: ["layout"] }),
      component(TEXT, { tags: ["text"] }),
      component(BADGE, { enabledByDefault: false }),
      component(TABLE, { props: tableProps, examples: tableExamples, tags: ["table", "report"] }),
      ...extra,
    ],
    { revision, name: "Demo" },
  );
}
const ALT_TABLE = { contractId: TABLE, implementationId: "alt.table", rendererKey: "alt.table", version: "1.0.0" };
const alt = pack("alt", [component("alt/chip@1", { tags: ["slider"] })], { name: "Alternates", bindings: [ALT_TABLE] });
const broken = pack("broken", [component("broken/widget@1")], { name: "Broken" });

const opened: Database.Database[] = [];
afterEach(() => opened.splice(0).forEach((db) => db.close()));

/** A service over `seeded` (none reserved) in `db`, with `libraries` on; a second call over the same `db` is a restart. */
function service(seeded: PackInput[], libraries: string[], env: CatalogEnvironment = envFor(seeded), db: Database.Database = database()): GenuiService {
  const table = { ...createCatalogTable({ env, builtins: seeded }), builtins: [] };
  const store = createAppearanceStore(db, { paths: appearancePaths, families: appearanceFamilies, copy: backgroundCopy, catalog: table });
  store.start();
  const genui = createGenuiService(db, store, table);
  choose(genui, { [LIBRARIES_PATH]: libraries });
  return genui;
}

function database(): Database.Database {
  const db = new Database(":memory:");
  opened.push(db);
  for (const statement of MIGRATIONS) db.exec(statement);
  return db;
}

function choose(genui: GenuiService, set: Record<string, unknown>): void {
  const { appearance } = genui.read();
  const expected = { epoch: appearance.epoch, revision: appearance.revision };
  const shown = genui.preview({ expected, set });
  if (!shown.ok || !("preview" in shown)) throw new Error(`preview refused: ${JSON.stringify(shown)}`);
  const done = genui.write({ expected, set, preview: shown.preview });
  if (!done.ok) throw new Error(`write refused: ${JSON.stringify(done)}`);
}

const BUILTINS = new Set<string>();
/** The fixtures' renderers stand in for the engine's views. */
const hasView = () => true;
const options = { builtins: BUILTINS, hasView };

/** Every component the index lists, page by page. */
function index(genui: GenuiService): GalleryComponent[] {
  const answer = galleryIndex(genui.read(), options, { offset: 0, limit: 50 });
  if (!answer.ok) throw new Error("stale");
  return answer.components;
}
const row = (genui: GenuiService, id: string) => index(genui).find((c) => c.id === id)!;
const states = (genui: GenuiService, id: string) => row(genui, id).examples.map((e) => [e.title, e.state, e.blockers.map((b) => b.id)]);

function examples(genui: GenuiService, id: string): Extract<GalleryExamplesAnswer, { ok: true }> {
  const answer = galleryExamples(genui.read(), id, options);
  if (!answer.ok) throw new Error(JSON.stringify(answer));
  return answer;
}

describe("example availability", () => {
  it("starts with Card and Text off: enabling Card makes only the empty variant usable, and Text makes both", () => {
    const genui = service([demo()], ["demo"]);
    choose(genui, { [componentPath(CARD)]: false, [componentPath(TEXT)]: false });
    expect(states(genui, CARD)).toEqual([
      ["With text", "preview-only", [CARD, TEXT]],
      ["Empty", "preview-only", [CARD]],
    ]);

    choose(genui, { [componentPath(CARD)]: true });
    expect(states(genui, CARD)).toEqual([
      ["With text", "preview-only", [TEXT]],
      ["Empty", "usable", []],
    ]);

    choose(genui, { [componentPath(TEXT)]: true });
    expect(states(genui, CARD)).toEqual([
      ["With text", "usable", []],
      ["Empty", "usable", []],
    ]);
  });

  it("names each blocker with its status and pack", () => {
    const genui = service([demo()], ["demo"]);
    choose(genui, { [componentPath(CARD)]: false, [componentPath(TEXT)]: false });
    const blockers = row(genui, CARD).examples[0]!.blockers;
    expect(blockers).toEqual([
      { id: CARD, alias: "DemoCardV1", status: "component-off", packId: "demo", library: "Demo", switchedOff: true },
      { id: TEXT, alias: "DemoTextV1", status: "component-off", packId: "demo", library: "Demo", switchedOff: true },
    ]);
    expect(row(genui, CARD).examples[0]!.reason).toBe("Preview if enabled: DemoCardV1 is off; DemoTextV1 is off.");
  });

  it("an active component's example with an off example-only child is preview only while its siblings stay usable", () => {
    const genui = service([demo([WITH_TEXT, WITH_BADGE, EMPTY])], ["demo"]);
    expect(row(genui, CARD).status).toBe("callable");
    expect(states(genui, CARD)).toEqual([
      ["With text", "usable", []],
      ["With a badge", "preview-only", [BADGE]],
      ["Empty", "usable", []],
    ]);
    // The preview still draws it, with the hypothetical active set.
    const fetched = examples(genui, CARD);
    expect(fetched.examples[1]).toMatchObject({ title: "With a badge", state: "preview-only", source: 'root = DemoCardV1("Release", [n1])\nn1 = DemoBadgeV1("New")' });
    expect(fetched.preview.answer.callable.map((c) => c.id)).toContain(BADGE);
    expect(fetched.preview.active).toBe(true);
  });

  it("counts the dependencies of the components an example uses, and names the one that is off", () => {
    const FRAME = "demo/frame@1";
    const WITH_FRAME: Example = { title: "With a frame", props: { title: "Framed", children: [{ use: FRAME, props: { label: "Inside" } }] } };
    const genui = service([demo([WITH_FRAME, EMPTY], 1, TABLE_EXAMPLES, [component(FRAME, { dependencies: [TEXT] })])], ["demo"]);
    expect(states(genui, CARD)).toEqual([
      ["With a frame", "usable", []],
      ["Empty", "usable", []],
    ]);
    // Text off takes Frame off with it; Frame back on is held back by Text.
    choose(genui, { [componentPath(TEXT)]: false, [componentPath(FRAME)]: false });
    choose(genui, { [componentPath(FRAME)]: true });
    const [framed, empty] = row(genui, CARD).examples;
    expect(framed!.blockers.map((b) => [b.id, b.status])).toEqual([
      [FRAME, "dependency-off"],
      [TEXT, "component-off"],
    ]);
    expect(framed!.reason).toBe("Preview if enabled: DemoTextV1 is off.");
    expect(empty!.state).toBe("usable");
    // Card itself does not depend on either.
    expect(row(genui, CARD).status).toBe("callable");
  });

  it("names a whole library that is off, and the component held back by it", () => {
    const genui = service([demo(), alt], ["alt"]);
    const chip = row(genui, "alt/chip@1");
    expect(chip.examples[0]!.state).toBe("usable");
    const card = row(genui, CARD);
    expect(card.status).toBe("pack-off");
    expect(card.examples.map((e) => e.state)).toEqual(["preview-only", "preview-only"]);
    expect(card.examples[0]!.blockers.map((b) => [b.id, b.status, b.library, b.switchedOff])).toEqual([
      [CARD, "pack-off", "Demo", false],
      [TEXT, "pack-off", "Demo", false],
    ]);
    expect(card.examples[0]!.reason).toBe("Preview if enabled: Demo is off.");
  });

  it("names a component's own switch when its library is off too, so turning the library on leaves no blocker unnamed", () => {
    const genui = service([demo(), alt], ["demo", "alt"]);
    choose(genui, { [componentPath(TEXT)]: false });
    choose(genui, { [LIBRARIES_PATH]: ["alt"] });
    const [withText, empty] = row(genui, CARD).examples;
    expect(withText!.blockers.map((b) => [b.id, b.status, b.switchedOff])).toEqual([
      [CARD, "pack-off", false],
      [TEXT, "pack-off", true],
    ]);
    expect(withText!.reason).toBe("Preview if enabled: Demo is off; DemoTextV1 is off.");
    expect(empty!.reason).toBe("Preview if enabled: Demo is off.");
  });

  it("an unwritable example keeps its title and reason and has no source", () => {
    const genui = service([demo()], ["demo"]);
    const view = withExamples(genui.read(), CARD, [EMPTY, { title: "Not finite", props: { title: "x", children: [{ use: TEXT, props: { label: Number.NaN } }] } }]);
    const answer = galleryExamples(view, CARD, options);
    if (!answer.ok) throw new Error("refused");
    expect(answer.examples.map((e) => [e.title, e.state, e.source, e.reason])).toEqual([
      ["Empty", "usable", 'root = DemoCardV1("Nothing yet", [])', null],
      ["Not finite", "cannot-render", null, "a number that is not finite"],
    ]);
  });

  it("an example that uses a component not installed cannot render, and says which", () => {
    const genui = service([demo()], ["demo"]);
    const view = withExamples(genui.read(), CARD, [{ title: "Ghost", props: { title: "x", children: [{ use: "ghost/thing@1", props: {} }] } }]);
    const answer = galleryExamples(view, CARD, options);
    expect(answer.ok && answer.examples[0]).toMatchObject({ title: "Ghost", state: "cannot-render", source: null, reason: "ghost/thing@1 is not installed" });
  });

  it("a pack this engine cannot draw cannot render, and does not hold back the examples of other packs", () => {
    const db = database();
    const before = service([demo()], ["demo", "broken"], envFor([demo(), broken]), db);
    expect(before.changeCatalog([{ op: "install", pack: broken }])).toMatchObject({ ok: true, changed: true });
    // Restarted under an engine without the broken pack's renderer.
    const genui = service([demo()], ["demo", "broken"], envFor([demo()]), db);
    expect(genui.read().catalog.unavailablePacks.has("broken")).toBe(true);
    const widget = row(genui, "broken/widget@1");
    expect(widget.status).toBe("unavailable");
    expect(widget.examples[0]!.state).toBe("cannot-render");
    expect(widget.examples[0]!.reason).toBe("pack broken this engine does not ship renderer broken.widget");
    expect(widget.examples[0]!.blockers).toEqual([]);
    expect(states(genui, CARD)).toEqual([
      ["With text", "usable", []],
      ["Empty", "usable", []],
    ]);
  });

  it("a component list too large for replies makes no example usable, and each says why", () => {
    // Within every published limit: 200 components, each with two optional 64-value enums.
    const values = Array.from({ length: 64 }, (_, i) => `choice-number-${String(i).padStart(2, "0")}-of-many`);
    const wide = pack(
      "wide",
      Array.from({ length: 200 }, (_, i) =>
        component(`wide/item-${String(i).padStart(3, "0")}@1`, {
          props: [
            { name: "label", type: { type: "string", maxLength: 200 }, optional: false },
            { name: "tone", type: { type: "enum", values }, optional: true },
            { name: "shade", type: { type: "enum", values }, optional: true },
          ],
        }),
      ),
      { name: "Wide" },
    );
    const genui = service([wide], ["wide"]);
    const reply = projectActiveSet(genui.read(), []);
    expect(reply.issues.map((i) => i.code)).toContain("too_large");
    expect(reply.callable).toEqual([]);
    const answer = galleryIndex(genui.read(), options, { offset: 0, limit: 50 });
    if (!answer.ok) throw new Error("stale");
    expect(answer.totals).toEqual({ components: 200, examples: 200, usable: 0, previewOnly: 0, cannotRender: 200 });
    const message = reply.issues.find((i) => i.code === "too_large")!.message;
    expect(answer.components[0]!.examples[0]).toMatchObject({ state: "cannot-render", reason: message, blockers: [] });
    const fetched = galleryExamples(genui.read(), "wide/item-000@1", options);
    expect(fetched.ok && fetched.examples[0]).toMatchObject({ state: "cannot-render", reason: message, source: null });
  });

  it("an example that fails to be judged cannot render, and the other components' examples are unaffected", () => {
    const genui = service([demo()], ["demo"]);
    const view = genui.read();
    const contracts = new Map(view.catalog.contracts);
    const text = contracts.get(TEXT)!;
    // A descriptor no catalog would hold: judging Text, or an example that uses it, throws.
    contracts.set(TEXT, { ...text, descriptor: { ...text.descriptor, dependencies: null as never } });
    const broken: GenuiView = { ...view, catalog: { ...view.catalog, contracts } };
    const answer = galleryIndex(broken, options, { offset: 0, limit: 50 });
    if (!answer.ok) throw new Error("stale");
    const states = (id: string) => answer.components.find((c) => c.id === id)!.examples.map((e) => [e.title, e.state]);
    expect(answer.components.find((c) => c.id === TEXT)!.examples[0]).toMatchObject({ state: "cannot-render", blockers: [], reason: expect.stringMatching(/^it could not be read: /) });
    expect(states(CARD)).toEqual([
      ["With text", "cannot-render"],
      ["Empty", "usable"],
    ]);
    expect(answer.components.find((c) => c.id === TABLE)!.examples.every((e) => e.state === "usable")).toBe(true);
  });

  it("a callable component whose view this version lacks cannot render", () => {
    const genui = service([demo()], ["demo"]);
    const answer = galleryExamples(genui.read(), TABLE, { builtins: BUILTINS, hasView: (key) => key !== "demo.table" });
    if (!answer.ok) throw new Error("refused");
    expect(answer.examples[0]).toMatchObject({ state: "cannot-render", source: null, reason: "DemoTableV1 cannot be shown by this version." });
  });
});

describe("identity, categories and files", () => {
  const keyed = (genui: GenuiService) => new Map(examples(genui, TABLE).examples.map((e) => [e.key, e.source]));

  it("keys each example by its contract, title and props, numbering exact duplicates, in declaration order", () => {
    const twice = [TABLE_EXAMPLES[0]!, TABLE_EXAMPLES[2]!, TABLE_EXAMPLES[3]!, TABLE_EXAMPLES[0]!];
    const genui = service([demo(undefined, 1, twice)], ["demo"]);
    const rows = row(genui, TABLE).examples;
    expect(rows.map((e) => [e.title, e.position, e.occurrence])).toEqual([
      ["Alpha", 0, 1],
      ["Same", 1, 1],
      ["Same", 2, 1],
      ["Alpha", 3, 2],
    ]);
    expect(new Set(rows.map((e) => e.key)).size).toBe(4);
    expect(rows[1]!.digest).not.toBe(rows[2]!.digest);
    expect(rows[3]!.digest).toBe(rows[0]!.digest);
    expect(rows.every((e) => e.key.startsWith(`${TABLE}#`))).toBe(true);
  });

  it("keeps identities through a reorder and a rebind, each resolving to the same source", () => {
    const genui = service([demo(), alt], ["demo", "alt"]);
    const before = keyed(genui);
    expect(before.size).toBe(4);

    const reordered = [TABLE_EXAMPLES[3]!, TABLE_EXAMPLES[1]!, TABLE_EXAMPLES[0]!, TABLE_EXAMPLES[2]!];
    expect(genui.changeCatalog([{ op: "install", pack: demo(undefined, 2, reordered) }])).toMatchObject({ ok: true, changed: true });
    expect(examples(genui, TABLE).examples.map((e) => e.title)).toEqual(["Same", "Beta", "Alpha", "Same"]);
    expect(keyed(genui)).toEqual(before);

    choose(genui, { [bindingPath(TABLE)]: "alt.table" });
    expect(row(genui, TABLE).implementation).toBe("alt.table");
    expect(row(genui, TABLE).implementations).toEqual(["demo.table", "alt.table"]);
    expect(keyed(genui)).toEqual(before);
  });

  it("an edited example is a different example", () => {
    const genui = service([demo()], ["demo"]);
    const before = row(genui, TABLE).examples[0]!.key;
    const edited = [{ ...TABLE_EXAMPLES[0]!, props: { columns: ["changed"] } }, ...TABLE_EXAMPLES.slice(1)];
    genui.changeCatalog([{ op: "install", pack: demo(undefined, 2, edited) }]);
    expect(row(genui, TABLE).examples[0]!.key).not.toBe(before);
    // The title alone counts too.
    const props = row(genui, TABLE).examples[1]!;
    const retitled = [edited[0]!, { ...TABLE_EXAMPLES[1]!, title: "Beta, renamed" }, ...TABLE_EXAMPLES.slice(2)];
    genui.changeCatalog([{ op: "install", pack: demo(undefined, 3, retitled) }]);
    const after = row(genui, TABLE).examples[1]!;
    expect(after.digest).toBe(props.digest);
    expect(after.key).not.toBe(props.key);
  });

  it("maps the built-ins by name, then the tags in order, case-insensitively, and Other last", () => {
    const d = (id: string, tags: string[] = []) => ({ id, tags }) as never;
    expect(["core/card@1", "core/stack@1", "core/text@1", "core/table@1", "interactive/metric@1", "interactive/slider@1", "interactive/button@1"].map((id) => categoryOf(d(id)))).toEqual([
      "layout",
      "layout",
      "content",
      "data",
      "data",
      "inputs",
      "inputs",
    ]);
    expect(categoryOf(d("x/a@1", ["Report", "Layout"]))).toBe("layout");
    expect(categoryOf(d("x/a@1", ["tests", "REPORT"]))).toBe("data");
    expect(categoryOf(d("x/a@1", ["Button"]))).toBe("inputs");
    expect(categoryOf(d("x/a@1", ["TEXT"]))).toBe("content");
    expect(categoryOf(d("x/a@1", ["tests"]))).toBe("other");
    expect(categoryOf(d("x/a@1"))).toBe("other");
  });

  it("lists categories and keeps the original tags", () => {
    const genui = service([demo(), alt], ["demo", "alt"]);
    const rows = index(genui);
    expect(rows.map((c) => [c.id, c.category, c.tags])).toEqual([
      ["alt/chip@1", "inputs", ["slider"]],
      [CARD, "layout", ["layout"]],
      [TEXT, "content", ["text"]],
      [BADGE, "other", []],
      [TABLE, "data", ["table", "report"]],
    ]);
  });

  it("suggests a safe file per example from its title, else the component's name, de-duplicated", () => {
    const d = (examples: Array<{ title: string }>) => ({ id: "demo/status-card@1", examples }) as never;
    expect(suggestedFiles(d([{ title: "Three checks" }, { title: "Three checks" }, { title: "../../etc/passwd" }, { title: "★★★" }, { title: "Été à Paris" }, { title: "three-checks-2" }]))).toEqual([
      "three-checks.ui",
      "three-checks-2.ui",
      "etc-passwd.ui",
      "status-card.ui",
      "ete-a-paris.ui",
      "three-checks-2-2.ui",
    ]);
  });
});

describe("the index and its freshness", () => {
  it("pages share one stamp, and a page asked for at an older stamp says to restart", () => {
    const genui = service([demo(), alt], ["demo", "alt"]);
    const handlers = galleryHandlers(genui, BUILTINS, hasView);
    const raw = handlers["genui.gallery"]({ limit: 2 });
    const first = galleryIndexAnswerSchema.parse(raw);
    if (!first.ok) throw new Error("stale");
    // The manager's order: by pack, then as each pack declares them.
    expect(first.components.map((c) => c.id)).toEqual(["alt/chip@1", CARD]);
    expect(first.next).toBe(2);
    expect(first.totals).toEqual({ components: 5, examples: 9, usable: 8, previewOnly: 1, cannotRender: 0 });

    const second = galleryIndexAnswerSchema.parse(handlers["genui.gallery"]({ stamp: first.stamp, offset: 2, limit: 2 }));
    if (!second.ok) throw new Error("stale");
    expect(second.stamp).toEqual(first.stamp);
    // Cut from the projection made for the first page, not projected again.
    const again = handlers["genui.gallery"]({ stamp: first.stamp, offset: 0, limit: 2 });
    expect(again.ok && raw.ok && again.components[0]).toBe(raw.ok && raw.components[0]);
    expect(second.components.map((c) => c.id)).toEqual([TEXT, BADGE]);
    const third = handlers["genui.gallery"]({ stamp: first.stamp, offset: 4, limit: 2 });
    expect(third).toMatchObject({ ok: true, next: null, components: [{ id: TABLE }] });

    choose(genui, { [componentPath(TEXT)]: false });
    const stale = handlers["genui.gallery"]({ stamp: first.stamp, offset: 2, limit: 2 });
    const { appearance, catalog } = genui.read();
    expect(stale).toEqual({ ok: false, code: "stale", stamp: { epoch: appearance.epoch, revision: appearance.revision, catalog: catalog.revision } });
    expect(appearance.revision).not.toBe(first.stamp.revision);
  });

  it("one reader projects again after a change, so a fresh read shows the new state", () => {
    const genui = service([demo(), alt], ["demo", "alt"]);
    const handlers = galleryHandlers(genui, BUILTINS, hasView);
    const cardOf = (answer: ReturnType<(typeof handlers)["genui.gallery"]>) => (answer.ok ? answer.components.find((c) => c.id === CARD)! : null);
    const before = handlers["genui.gallery"]({});
    expect(cardOf(before)!.examples.map((e) => e.state)).toEqual(["usable", "usable"]);

    choose(genui, { [componentPath(TEXT)]: false });
    const after = handlers["genui.gallery"]({});
    expect(after.ok && before.ok && after.stamp).not.toEqual(before.ok && before.stamp);
    expect(cardOf(after)!.examples.map((e) => [e.state, e.blockers.map((b) => b.id)])).toEqual([
      ["preview-only", [TEXT]],
      ["usable", []],
    ]);
  });

  it("a delayed examples answer from before a pack revision change is not current, and the server refuses its stamp", () => {
    const genui = service([demo(), alt], ["demo", "alt"]);
    const handlers = galleryHandlers(genui, BUILTINS, hasView);
    const late = galleryExamplesAnswerSchema.parse(handlers["genui.gallery.examples"]({ id: TABLE }));
    if (!late.ok) throw new Error("refused");
    expect(isCurrentExamples(late, { id: TABLE, stamp: late.stamp })).toBe(true);
    expect(isCurrentExamples(late, { id: CARD, stamp: late.stamp })).toBe(false);

    genui.changeCatalog([{ op: "install", pack: demo(undefined, 2) }]);
    const now = galleryIndex(genui.read(), options, { offset: 0, limit: 50 });
    if (!now.ok) throw new Error("stale");
    expect(now.stamp.catalog).toBe(late.stamp.catalog + 1);
    expect(isCurrentExamples(late, { id: TABLE, stamp: now.stamp })).toBe(false);
    expect(handlers["genui.gallery.examples"]({ id: TABLE, stamp: late.stamp })).toEqual({ ok: false, code: "stale", stamp: now.stamp });
    const fresh = handlers["genui.gallery.examples"]({ id: TABLE, stamp: now.stamp });
    expect(fresh.ok && isCurrentExamples(fresh, { id: TABLE, stamp: now.stamp })).toBe(true);
  });

  it("the index and each component's examples agree on every state, blocker and reason", () => {
    const FRAME = "demo/frame@1";
    const WITH_FRAME: Example = { title: "With a frame", props: { title: "Framed", children: [{ use: FRAME, props: { label: "Inside" } }] } };
    const genui = service([demo([WITH_TEXT, WITH_BADGE, WITH_FRAME, EMPTY], 1, TABLE_EXAMPLES, [component(FRAME, { dependencies: [TEXT] })]), alt], ["demo"]);
    choose(genui, { [componentPath(TEXT)]: false, [componentPath(FRAME)]: false });
    const listed = index(genui);
    expect(new Set(listed.flatMap((c) => c.examples.map((e) => e.state)))).toEqual(new Set(["usable", "preview-only"]));
    for (const c of listed) {
      const fetched = examples(genui, c.id);
      expect(fetched.component).toEqual((({ examples: _, ...rest }) => rest)(c));
      expect(fetched.examples.map(({ source: _, ...rest }) => rest)).toEqual(c.examples);
    }
  });

  it("an unknown component is refused with the current stamp", () => {
    const genui = service([demo()], ["demo"]);
    const answer = galleryHandlers(genui, BUILTINS, hasView)["genui.gallery.examples"]({ id: "nope/none@1" });
    expect(answer).toMatchObject({ ok: false, code: "unknown_component", stamp: { catalog: genui.read().catalog.revision } });
  });

  it("reads write nothing", () => {
    const genui = service([demo([WITH_TEXT, WITH_BADGE, EMPTY])], ["demo"]);
    choose(genui, { [componentPath(CARD)]: false });
    const before = genui.read();
    const handlers = galleryHandlers(genui, BUILTINS, hasView);
    handlers["genui.gallery"]({});
    for (const c of index(genui)) handlers["genui.gallery.examples"]({ id: c.id });
    const after = genui.read();
    expect(after.appearance.revision).toBe(before.appearance.revision);
    expect(after.appearance.values).toEqual(before.appearance.values);
    expect(after.catalog.revision).toBe(before.catalog.revision);
  });

  it("writes usable sources with the agent writer over the actual callable set", () => {
    const genui = service([demo()], ["demo"]);
    const view = genui.read();
    const card = view.catalog.contracts.get(CARD)!;
    const lookup = (id: string) => (view.active.entries.get(id)?.callable ? { alias: view.catalog.contracts.get(id)!.alias, props: view.catalog.contracts.get(id)!.descriptor.props } : undefined);
    const expected = card.descriptor.examples.map((e) => (writeExample(card.descriptor, e, lookup) as { source: string }).source);
    expect(examples(genui, CARD).examples.map((e) => e.source)).toEqual(expected);
  });
});

/** `view` with `id`'s examples replaced, as no validated pack could ship them. */
function withExamples(view: GenuiView, id: string, replaced: Example[]): GenuiView {
  const contracts = new Map(view.catalog.contracts);
  const entry = contracts.get(id)!;
  contracts.set(id, { ...entry, descriptor: { ...entry.descriptor, examples: replaced } });
  const catalog: CatalogSnapshot = { ...view.catalog, contracts };
  return { ...view, catalog };
}
