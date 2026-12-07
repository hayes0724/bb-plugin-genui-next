// The manager's write methods against a real store and service: each makes
// the same change as its CLI command, through the same planner and preview
// token; a batch that would break dependants writes nothing unless told to
// turn them off, and then writes once; style writes and inherits.
import Database from "better-sqlite3";
import { PluginCliError, type PluginCliCommand } from "@get-bb/plugin-sdk";
import { afterEach, describe, expect, it } from "vitest";
import { appearanceFamilies, appearancePaths } from "../appearance/paths";
import { createAppearanceStore } from "../appearance/store";
import { backgroundCopy } from "../background/legacy-copy";
import { MIGRATIONS } from "../migrations";
import { genuiCommands } from "./commands";
import { managerHandlers, type Intent, type WriteResult } from "./manager-rpc";
import { componentPath, componentStylePath, LIBRARIES_PATH, stylePath } from "./paths";
import { createCatalogTable } from "./persist";
import type { PackInput } from "./schema";
import { createGenuiService, type GenuiService } from "./service";
import { component, envFor, pack, threePackFixture } from "./test-fixtures";

const [core, reports, custom] = threePackFixture() as [PackInput, PackInput, PackInput];
const alt = pack("alt", [component("alt/a@1"), component("alt/b@1")]);
const dash = pack("dash", [component("dash/board@1", { dependencies: ["reports/view-00@1"] })]);
const deep = pack("deep", [component("deep/panel@1", { dependencies: ["dash/board@1"] })]);
const styled = pack("styled", [component("styled/tile@1", { style: ["density", "surface"] })]);
const installed = [core, reports, custom, alt, dash, deep, styled];

const opened: Database.Database[] = [];
afterEach(() => opened.splice(0).forEach((db) => db.close()));

/** Two services over copies of the same state, so the CLI and the manager each make the change once. */
function service(): GenuiService {
  const db = new Database(":memory:");
  opened.push(db);
  for (const statement of MIGRATIONS) db.exec(statement);
  const table = { ...createCatalogTable({ env: envFor(installed), builtins: installed }), builtins: [] };
  const store = createAppearanceStore(db, { paths: appearancePaths, families: appearanceFamilies, copy: backgroundCopy, catalog: table });
  store.start();
  const genui = createGenuiService(db, store, table);
  choose(genui, { [LIBRARIES_PATH]: ["core", "reports", "custom", "dash", "deep", "styled"] });
  return genui;
}

function choose(genui: GenuiService, set: Record<string, unknown>): void {
  const { appearance } = genui.read();
  const expected = { epoch: appearance.epoch, revision: appearance.revision };
  const shown = genui.preview({ expected, set });
  if (!shown.ok || !("preview" in shown)) throw new Error(`preview refused: ${JSON.stringify(shown)}`);
  const done = genui.write({ expected, set, preview: shown.preview });
  if (!done.ok) throw new Error(`write refused: ${JSON.stringify(done)}`);
}

const handlers = (genui: GenuiService) => managerHandlers(genui, new Set(["core"]));
const tokenOf = (result: WriteResult) => {
  if (!result.ok) throw new Error(`expected a preview, got ${JSON.stringify(result)}`);
  return result.value.token as string;
};
const revision = (genui: GenuiService) => genui.read().appearance.revision;
const values = (genui: GenuiService) => genui.read().appearance.values;

/** The CLI command's JSON reply, or its refusal's code, message and hint. */
async function cli(genui: GenuiService, path: string, positionals: Record<string, unknown>, options: Record<string, unknown> = {}) {
  const command = genuiCommands(genui)[path] as PluginCliCommand;
  try {
    const result = (await (command.run as (input: unknown, ctx: unknown) => unknown)({ positionals, options: { ...options, json: true } }, {})) as { stdout: string };
    return { ok: true, value: JSON.parse(result.stdout) };
  } catch (error) {
    if (!(error instanceof PluginCliError)) throw error;
    return { ok: false, code: error.code, message: error.message, ...(error.hint === undefined ? {} : { hint: error.hint }) };
  }
}

/** Without the per-start epoch, which differs between two services. */
const portable = (reply: unknown) => JSON.parse(JSON.stringify(reply, (key, value) => (key === "epoch" || key === "token" ? "·" : value)));

describe("selection: the same change as the CLI", () => {
  const cases: Array<{ intent: Intent; path: string; positionals: Record<string, unknown>; options?: Record<string, unknown> }> = [
    { intent: { kind: "enable", packs: ["alt"] }, path: "genui library enable", positionals: { packs: ["alt"] } },
    { intent: { kind: "disable", packs: ["custom"] }, path: "genui library disable", positionals: { packs: ["custom"] } },
    { intent: { kind: "disable", packs: ["reports"] }, path: "genui library disable", positionals: { packs: ["reports"] } },
    { intent: { kind: "disable", packs: ["reports"], disableDependants: true }, path: "genui library disable", positionals: { packs: ["reports"] }, options: { "disable-dependants": true } },
    { intent: { kind: "swap", from: "custom", to: "alt" }, path: "genui library swap", positionals: { old: "custom", new: "alt" } },
    { intent: { kind: "bind", id: "core/table@1", implementation: "reports.table" }, path: "genui component bind", positionals: { id: "core/table@1", implementation: "reports.table" } },
    { intent: { kind: "components", ids: ["core/text@1", "alt/a@1"], on: false }, path: "genui component disable", positionals: { ids: ["core/text@1", "alt/a@1"] } },
    { intent: { kind: "components", ids: ["reports/view-00@1"], on: false }, path: "genui component disable", positionals: { ids: ["reports/view-00@1"] } },
    { intent: { kind: "components", ids: ["core/text@1"], on: true }, path: "genui component enable", positionals: { ids: ["core/text@1"] } },
    { intent: { kind: "components", ids: ["core/nope@1"], on: true }, path: "genui component enable", positionals: { ids: ["core/nope@1"] } },
    { intent: { kind: "enable", packs: ["nope"] }, path: "genui library enable", positionals: { packs: ["nope"] } },
  ];
  for (const { intent, path, positionals, options = {} } of cases) {
    it(`${JSON.stringify(intent)}, previewed and committed`, async () => {
      const viaCli = service();
      const viaManager = service();
      const preview = handlers(viaManager)["genui.selection"]({ intent, preview: true });
      expect(portable(preview)).toEqual(portable(await cli(viaCli, path, positionals, { ...options, preview: true })));
      const token = preview.ok ? (preview.value as { token: string }).token : undefined;
      const committed = handlers(viaManager)["genui.selection"]({ intent, preview: false, ...(token === undefined ? {} : { expect: token }) });
      expect(portable(committed)).toEqual(portable(await cli(viaCli, path, positionals, options)));
      expect(values(viaManager)).toEqual(values(viaCli));
    });
  }
});

describe("batch turn off", () => {
  it("that would break dependants writes nothing and names them", () => {
    const genui = service();
    const before = revision(genui);
    const refused = handlers(genui)["genui.selection"]({ intent: { kind: "components", ids: ["reports/view-00@1", "reports/view-01@1"], on: false }, preview: true });
    expect(refused).toMatchObject({ ok: false, code: "broken_dependants", message: expect.stringContaining("dash/board@1, deep/panel@1") });
    expect(revision(genui)).toBe(before);
  });

  it("with dependants turned off previews the whole set, then writes it once", () => {
    const genui = service();
    const before = revision(genui);
    const intent: Intent = { kind: "components", ids: ["reports/view-00@1", "reports/view-01@1"], on: false, disableDependants: true };
    const shown = handlers(genui)["genui.selection"]({ intent, preview: true });
    expect(shown).toMatchObject({ ok: true, value: { turnedOff: ["dash/board@1", "deep/panel@1"], preview: { lost: ["dash/board@1", "deep/panel@1", "reports/view-00@1", "reports/view-01@1"] } } });
    expect(revision(genui)).toBe(before);
    const done = handlers(genui)["genui.selection"]({ intent, preview: false, expect: tokenOf(shown) });
    expect(done).toMatchObject({ ok: true, value: { changed: true, revision: { before, after: before + 1 } } });
    for (const id of ["reports/view-00@1", "reports/view-01@1", "dash/board@1", "deep/panel@1"]) expect(values(genui)[componentPath(id)]).toBe(false);
  });

  it("refuses a commit whose effect moved since the preview, writing nothing", () => {
    const genui = service();
    const intent: Intent = { kind: "components", ids: ["core/view-10@1"], on: false };
    const shown = handlers(genui)["genui.selection"]({ intent, preview: true });
    // Core goes off, so turning its component off no longer loses anything.
    choose(genui, { [LIBRARIES_PATH]: ["reports", "dash", "deep", "styled"] });
    const before = revision(genui);
    const done = handlers(genui)["genui.selection"]({ intent, preview: false, expect: tokenOf(shown) });
    expect(done).toMatchObject({ ok: false, code: expect.stringMatching(/^conflict_/) });
    expect(revision(genui)).toBe(before);
  });

  it("changes nothing when every component already has that choice", () => {
    const genui = service();
    expect(handlers(genui)["genui.selection"]({ intent: { kind: "components", ids: ["core/text@1"], on: true }, preview: false })).toMatchObject({ ok: true, value: { changed: false } });
  });
});

describe("library remove", () => {
  it("is the CLI's removal, refused by name while another library depends on it", async () => {
    const viaCli = service();
    const viaManager = service();
    const refused = handlers(viaManager)["genui.library.remove"]({ packId: "reports", preview: true });
    expect(refused).toMatchObject({ ok: false, code: "has_dependants", message: expect.stringContaining("dash/board@1 (dash)") });
    expect(portable(refused)).toEqual(portable(await cli(viaCli, "genui library remove", { pack: "reports" }, { preview: true })));
    const shown = handlers(viaManager)["genui.library.remove"]({ packId: "alt", preview: true });
    expect(shown).toMatchObject({ ok: true, value: { preview: { removed: ["alt/a@1", "alt/b@1"] } } });
    const done = handlers(viaManager)["genui.library.remove"]({ packId: "alt", preview: false, expect: tokenOf(shown) });
    expect(done).toMatchObject({ ok: true, value: { changed: true } });
    expect(viaManager.read().catalog.packs.has("alt")).toBe(false);
  });
});

describe("style", () => {
  const at = (genui: GenuiService) => {
    const { epoch, revision } = genui.read().appearance;
    return { epoch, revision };
  };

  it("sets and inherits a shared leaf and a component's leaf", () => {
    const genui = service();
    const set = handlers(genui)["genui.style.set"];
    expect(set({ expected: at(genui), leaf: "density", value: "compact" })).toMatchObject({ ok: true, changed: true });
    expect(values(genui)[stylePath("density")]).toBe("compact");
    expect(set({ expected: at(genui), leaf: "surface", value: "raised", component: "styled/tile@1" })).toMatchObject({ ok: true, changed: true });
    expect(values(genui)[componentStylePath("styled/tile@1", "surface")]).toBe("raised");
    expect(set({ expected: at(genui), leaf: "density", value: null })).toMatchObject({ ok: true, changed: true });
    expect(values(genui)[stylePath("density")]).toBe("comfortable");
    expect(set({ expected: at(genui), leaf: "surface", value: null, component: "styled/tile@1" })).toMatchObject({ ok: true });
    expect(values(genui)[componentStylePath("styled/tile@1", "surface")]).toBeUndefined();
  });

  it("refuses a value the leaf does not have, a leaf the component does not support, and a stale basis", () => {
    const genui = service();
    const set = handlers(genui)["genui.style.set"];
    const before = revision(genui);
    // The allowlist's own message: the store would refuse these too, with code invalid.
    expect(set({ expected: at(genui), leaf: "density", value: "huge" })).toMatchObject({ ok: false, code: "invalid", message: "density has no value huge; its values are compact, comfortable, roomy." });
    expect(set({ expected: at(genui), leaf: "density", value: "raised" })).toMatchObject({ ok: false, code: "invalid", message: "density has no value raised; its values are compact, comfortable, roomy." });
    expect(set({ expected: at(genui), leaf: "accent", value: "neutral", component: "styled/tile@1" })).toMatchObject({ ok: false, code: "unsupported" });
    expect(set({ expected: at(genui), leaf: "density", value: "compact", component: "styled/nope@1" })).toMatchObject({ ok: false, code: "unsupported", message: "styled/nope@1 does not use the density setting." });
    expect(set({ expected: at(genui), leaf: "density", value: null, component: "styled/nope@1" })).toMatchObject({ ok: false, code: "unsupported" });
    const stale = at(genui);
    set({ expected: stale, leaf: "density", value: "compact" });
    expect(set({ expected: stale, leaf: "density", value: "roomy" })).toMatchObject({ ok: false, code: "conflict" });
    expect(revision(genui)).toBe(before + 1);
  });
});

describe("preview", () => {
  const draft = {
    name: "banner",
    alias: "BannerV1",
    purpose: "A titled banner.",
    props: [{ name: "heading", type: { type: "string", maxLength: 100 }, optional: false }],
    template: { use: "Card", props: { title: { input: "heading" }, children: { nodes: [{ use: "Text", props: { label: { value: "Hi" } } }] } } },
    examples: [{ title: "Basic", props: { heading: "Build" } }],
  };
  const unchanged = (genui: GenuiService) => {
    const { appearance, catalog } = genui.read();
    return { revision: appearance.revision, catalog: catalog.revision, custom: catalog.packs.get("custom")?.revision };
  };

  it("draws an inactive component as if it were on, with its examples as fence source, and writes nothing", () => {
    const genui = service();
    const before = unchanged(genui);
    const shown = handlers(genui)["genui.manager.preview"]({ id: "alt/a@1" });
    if (!shown.ok) throw new Error(JSON.stringify(shown));
    expect(shown.active).toBe(false);
    expect(shown.answer.callable.map((c) => c.id)).toContain("alt/a@1");
    expect(shown.examples).toEqual([{ title: "Basic", code: 'root = AltAV1("Hello")', reason: null }]);
    expect(unchanged(genui)).toEqual(before);
    expect(handlers(genui)["genui.manager"]().components.find((r) => r.id === "alt/a@1")!.status).toBe("pack-off");
  });

  it("turns on what its examples use, so an example is drawable while that component is off", () => {
    const genui = service();
    choose(genui, { [componentPath("core/text@1")]: false, [componentPath("custom/status-card@1")]: false });
    const shown = handlers(genui)["genui.manager.preview"]({ id: "core/card@1" });
    if (!shown.ok) throw new Error(JSON.stringify(shown));
    expect(shown.active).toBe(true);
    expect(shown.examples[0]).toEqual({ title: "Card with text", code: 'root = Card("Status", [n1])\nn1 = Text("OK")', reason: null });
  });

  it("draws an unsaved definition, and saves nothing", () => {
    const genui = service();
    const before = unchanged(genui);
    const shown = handlers(genui)["genui.manager.preview"]({ definition: draft });
    if (!shown.ok) throw new Error(JSON.stringify(shown));
    expect(shown.id).toBe("custom/banner@1");
    expect(shown.answer.recipes.map((r) => r.alias)).toContain("BannerV1");
    expect(shown.examples).toEqual([{ title: "Basic", code: 'root = BannerV1("Build")', reason: null }]);
    expect(unchanged(genui)).toEqual(before);
    expect(genui.read().catalog.contracts.has("custom/banner@1")).toBe(false);
  });

  it("answers an invalid definition with its issues, each with its place", () => {
    const genui = service();
    const shown = handlers(genui)["genui.manager.preview"]({ definition: { ...draft, template: { use: "Nope", props: {} } } });
    expect(shown).toMatchObject({ ok: false, issues: [expect.objectContaining({ code: expect.any(String), path: expect.stringContaining("template"), message: expect.stringContaining("Nope") })] });
  });

  it("refuses a component that is not installed", () => {
    expect(handlers(service())["genui.manager.preview"]({ id: "core/nope@1" })).toMatchObject({ ok: false, issues: [{ code: "unknown_component" }] });
  });
});
