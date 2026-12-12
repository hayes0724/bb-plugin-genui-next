// The reply component list (genui.activeSet) over a large library, through
// the genui service as replies get it. With the 200-component wide pack on,
// the list is past the size cap. A component or library that is only turned
// off keeps its signature, so turning things off does not bring the list
// back. A catalog with nothing removed projects the bytes pinned here.
import { createHash } from "node:crypto";
import Database from "better-sqlite3";
import { describe, expect, it } from "vitest";
import { appearanceFamilies, appearancePaths } from "../appearance/paths";
import { createAppearanceStore } from "../appearance/store";
import { backgroundCopy } from "../background/legacy-copy";
import { MIGRATIONS } from "../migrations";
import { ACTIVE_SET_MAX_BYTES, libraryKeyOf, projectActiveSet, type ActiveSetAnswer } from "./active-answer";
import { resolveActiveSet } from "./active-set";
import { applyCatalogChanges, emptyCatalog } from "./catalog";
import { customAnswer, RECIPES } from "./fence/fixtures";
import { componentPath, LIBRARIES_PATH } from "./paths";
import { createCatalogTable } from "./persist";
import { selectionFromValues } from "./selection";
import { createGenuiService, type GenuiService } from "./service";
import { component, envFor, pack, threePackFixture } from "./test-fixtures";

/** One valid pack within every published limit: `count` components, each with two optional 64-value enums. */
function widePack(count = 200, revision = 1) {
  const values = Array.from({ length: 64 }, (_, i) => `choice-number-${String(i).padStart(2, "0")}-of-many`);
  const ids = Array.from({ length: count }, (_, i) => `wide/item-${String(i).padStart(3, "0")}@1`);
  return pack(
    "wide",
    ids.map((id) =>
      component(id, {
        props: [
          { name: "label", type: { type: "string", maxLength: 200 }, optional: false },
          { name: "tone", type: { type: "enum", values }, optional: true },
          { name: "shade", type: { type: "enum", values }, optional: true },
        ],
      }),
    ),
    { name: "Wide", revision },
  );
}

const CORE = pack("core", [
  component("core/text@1"),
  component("core/stack@1", { props: [{ name: "children", type: { type: "slot", multiple: true, maxItems: 50 }, optional: true }], examples: [{ title: "Empty", props: {} }] }),
]);

function choose(genui: GenuiService, set: Record<string, unknown>) {
  const { appearance } = genui.read();
  const expected = { epoch: appearance.epoch, revision: appearance.revision };
  const shown = genui.preview({ expected, set });
  if (!shown.ok || !("preview" in shown)) throw new Error(JSON.stringify(shown));
  const done = genui.write({ expected, set, preview: shown.preview });
  if (!done.ok) throw new Error(JSON.stringify(done));
}

function change(genui: GenuiService, changes: Parameters<GenuiService["changeCatalog"]>[0]) {
  const outcome = genui.changeCatalog(changes);
  if (!outcome.ok) throw new Error(JSON.stringify(outcome));
}

/** The service with Core and the 200-component wide pack installed and both libraries on. */
function wideService(): GenuiService {
  const db = new Database(":memory:");
  for (const statement of MIGRATIONS) db.exec(statement);
  // The env must ship every renderer the installed packs name, or the install is refused.
  const table = { ...createCatalogTable({ env: envFor([CORE, widePack()]), builtins: [CORE] }), builtins: [] };
  const store = createAppearanceStore(db, { paths: appearancePaths, families: appearanceFamilies, copy: backgroundCopy, catalog: table });
  store.start();
  const genui = createGenuiService(db, store, table);
  change(genui, [{ op: "install", pack: widePack() }]);
  choose(genui, { [LIBRARIES_PATH]: ["core", "wide"] });
  return genui;
}

/** What a reply gets: the capped answer, and the bytes the cap compares. */
const reply = (genui: GenuiService) => ({
  answer: projectActiveSet(genui.read(), []),
  bytes: new TextEncoder().encode(JSON.stringify(projectActiveSet(genui.read(), [], Number.POSITIVE_INFINITY))).length,
});
const tooLarge = (answer: ActiveSetAnswer) => answer.issues.some((i) => i.code === "too_large");

describe("the reply component list over a large library", () => {
  it("is past the cap with the wide pack on", () => {
    const { answer, bytes } = reply(wideService());
    expect(bytes).toBeGreaterThan(ACTIVE_SET_MAX_BYTES);
    expect(tooLarge(answer)).toBe(true);
    expect(answer.callable).toEqual([]);
  });

  it("stays past the cap while the wide pack is only turned off, in part or whole", () => {
    const genui = wideService();
    choose(genui, Object.fromEntries(widePack().components!.slice(0, 100).map((c) => [componentPath(c.id), false])));
    expect(tooLarge(reply(genui).answer)).toBe(true);
    choose(genui, { [LIBRARIES_PATH]: ["core"] });
    expect(tooLarge(reply(genui).answer)).toBe(true);
  });
});

describe("a catalog with nothing removed", () => {
  const fixture = threePackFixture();
  const env = envFor(fixture);
  const installed = (() => {
    const result = applyCatalogChanges(emptyCatalog(), fixture.map((p) => ({ op: "install" as const, pack: p })), { expectedRevision: 0, env });
    if (!result.ok) throw new Error(JSON.stringify(result.issues));
    return result.snapshot;
  })();
  const answerOf = (values: Record<string, unknown>) =>
    projectActiveSet({ appearance: { epoch: "e1", seq: 7, catalogRev: installed.revision, values }, catalog: installed, active: resolveActiveSet(installed, selectionFromValues(values)) }, []);
  const sha = (text: string) => createHash("sha256").update(text).digest("hex").slice(0, 16);

  // Pinned from the projection before removed entries lost their signatures:
  // callable, recipe, off, library-off and dependency-off entries keep every byte,
  // and so does the library key (and with it the agent tools' rev).
  it.each([
    ["all on", () => answerOf({ [LIBRARIES_PATH]: ["core", "reports", "custom"] }), [], "2ec5aaf2d85a8752", "9c449488453d5da5"],
    ["components and a library off", () => answerOf({ [LIBRARIES_PATH]: ["core", "custom"], [componentPath("core/text@1")]: false }), ["component-off", "dependency-off", "pack-off"], "302d04ce2774364e", "5e9e0bf85b153fa5"],
    ["recipes, one held back by a dependency", () => customAnswer([RECIPES.status, RECIPES.twice], { [componentPath("core/text@1")]: false }), ["component-off", "dependency-off"], "0e5869cf01babec8", "60b85c98941579f4"],
  ])("projects the same bytes: %s", (_name, answer, reasons, bytes, key) => {
    const a = answer();
    expect([...new Set(a.unavailable.map((u) => u.reason))].sort()).toEqual(reasons);
    expect([sha(JSON.stringify(a)), sha(libraryKeyOf(a))]).toEqual([bytes, key]);
  });
});
