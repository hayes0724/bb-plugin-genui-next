// The library and component commands against a real store and service on a
// real database: reads, library writes, the Table binding, Custom definitions,
// the --preview / --expect token and its refusals, and agreement with the
// manager's answer after a restart.
import Database from "better-sqlite3";
import { PluginCliError, type PluginCliCommand } from "@get-bb/plugin-sdk";
import { afterEach, describe, expect, it } from "vitest";
import { appearanceFamilies, appearancePaths } from "../appearance/paths";
import { createAppearanceStore, type AppearanceStore } from "../appearance/store";
import { backgroundCopy } from "../background/legacy-copy";
import { MIGRATIONS } from "../migrations";
import { projectActiveSet } from "./active-answer";
import type { CatalogEnvironment } from "./catalog";
import { decodeToken, effectDigest, genuiCommands, MAX_TOKEN_LENGTH } from "./commands";
import { BUILTIN_PACKS } from "./engine";
import { managerHandlers } from "./manager-rpc";
import type { CustomDefinition } from "./custom";
import { bindingPath, componentPath, LIBRARIES_PATH } from "./paths";
import { createCatalogTable } from "./persist";
import type { PackInput } from "./schema";
import { createGenuiService, type GenuiService } from "./service";
import { component, envFor, pack, threePackFixture } from "./test-fixtures";

const [core, reports, custom] = threePackFixture() as [PackInput, PackInput, PackInput];
/** A distinct pack to swap Reports for. */
const alt = pack("alt", [component("alt/a@1"), component("alt/b@1"), component("alt/c@1")]);
/** Depends on a Reports component, so turning Reports off breaks it. */
const dash = pack("dash", [component("dash/board@1", { dependencies: ["reports/view-00@1"] })]);
/** Depends on Dash's board, so it breaks with Dash: a dependant of a dependant. */
const deep = pack("deep", [component("deep/panel@1", { dependencies: ["dash/board@1"] })]);
/** Installed, then (see `withoutFuture`) served by no renderer this engine ships, so it cannot be used. */
const future = pack("future", [component("future/x@1")]);
const installed = [core, reports, custom, alt, dash, deep, future];
const env: CatalogEnvironment = envFor(installed);
const TABLE = "core/table@1";
const idsOf = (p: PackInput) => p.components!.map((c) => c.id);

const opened: Database.Database[] = [];
afterEach(() => opened.splice(0).forEach((db) => db.close()));

function database(): Database.Database {
  const db = new Database(":memory:");
  opened.push(db);
  for (const statement of MIGRATIONS) db.exec(statement);
  return db;
}

interface Started {
  db: Database.Database;
  store: AppearanceStore;
  genui: GenuiService;
}

/** One server start over `db`, as a restart builds it: a fresh store (and epoch), catalog table and service. */
function start(db: Database.Database, packs: readonly PackInput[] = installed, reserved = false, engine: CatalogEnvironment = envFor([...packs])): Started {
  const seeded = createCatalogTable({ env: engine, builtins: packs });
  const table = reserved ? seeded : { ...seeded, builtins: [] };
  const store = createAppearanceStore(db, { paths: appearancePaths, families: appearanceFamilies, copy: backgroundCopy, catalog: table });
  store.start();
  return { db, store, genui: createGenuiService(db, store, table) };
}

/** Writes a selection blind of any preview, as a person in the manager would after confirming. */
function choose(genui: GenuiService, set: Record<string, unknown>): void {
  const { appearance } = genui.read();
  const expected = { epoch: appearance.epoch, revision: appearance.revision };
  const shown = genui.preview({ expected, set });
  if (!shown.ok || !("preview" in shown)) throw new Error(`preview refused: ${JSON.stringify(shown)}`);
  const done = genui.write({ expected, set, preview: shown.preview });
  if (!done.ok) throw new Error(`write refused: ${JSON.stringify(done)}`);
}

/** The engine after an update that dropped `future`'s renderer. */
const withoutFuture = (): CatalogEnvironment => {
  const engine = envFor(installed);
  return { ...engine, nativeRenderers: new Set([...engine.nativeRenderers].filter((key) => key !== "future.x")) };
};

/**
 * A started service with core, reports and custom on, as the person's own
 * list, restarted once on an engine that cannot serve `future`.
 */
function ready(): Started {
  const db = database();
  choose(start(db).genui, { [LIBRARIES_PATH]: ["core", "reports", "custom"] });
  return start(db, installed, false, withoutFuture());
}

type Ran =
  | { exitCode: 0; out: Record<string, any>; text: string }
  | { exitCode: number; code: string; message: string; hint: string | undefined };

/** Runs one command as the CLI would after parsing; a refusal comes back as its code. */
async function run(genui: GenuiService, path: string, positionals: Record<string, unknown>, options: Record<string, unknown> = {}, cwd?: string): Promise<Ran> {
  const command = genuiCommands(genui)[path] as PluginCliCommand;
  const call = (json: boolean) => (command.run as (input: unknown, ctx: unknown) => unknown)({ positionals, options: { ...options, json } }, cwd === undefined ? {} : { cwd });
  try {
    const result = (await call(true)) as { exitCode: 0; stdout: string };
    return { exitCode: result.exitCode, out: JSON.parse(result.stdout), text: "" };
  } catch (error) {
    if (!(error instanceof PluginCliError)) throw error;
    return { exitCode: error.exitCode, code: error.code, message: error.message, hint: error.hint };
  }
}
/** The same command's human text. */
async function text(genui: GenuiService, path: string, positionals: Record<string, unknown>, options: Record<string, unknown> = {}): Promise<string> {
  const command = genuiCommands(genui)[path] as PluginCliCommand;
  const result = (await (command.run as (input: unknown, ctx: unknown) => unknown)({ positionals, options: { ...options, json: false } }, {})) as { stdout: string };
  return result.stdout;
}

const ok = (ran: Ran) => {
  if (ran.exitCode !== 0 || !("out" in ran)) throw new Error(`expected success, got ${JSON.stringify(ran)}`);
  return ran.out;
};
const refusal = (ran: Ran) => {
  if (!("code" in ran)) throw new Error(`expected a refusal, got ${JSON.stringify(ran)}`);
  return ran;
};
const libraries = (genui: GenuiService) => genui.read().appearance.values[LIBRARIES_PATH];
const revision = (genui: GenuiService) => genui.read().appearance.revision;
const callableOf = (genui: GenuiService, p: PackInput) => idsOf(p).filter((id) => genui.read().active.callable.includes(id));

describe("library list and component list", () => {
  it("count what the active set counts; filters change the rows, never the totals", async () => {
    const { genui } = ready();
    const view = genui.read();
    const listedLibraries = ok(await run(genui, "genui library list", {}));
    expect(listedLibraries.totals).toEqual({ installed: view.active.counts.installed, callable: view.active.counts.callable });
    const row = (id: string) => listedLibraries.libraries.find((r: { id: string }) => r.id === id);
    expect(row("reports")).toMatchObject({ on: true, available: true, installed: 35, callable: 35, revision: 1 });
    expect(row("alt")).toMatchObject({ on: false, callable: 0, installed: 3 });
    expect(row("future")).toMatchObject({ available: false, reason: expect.any(String) });
    expect(listedLibraries.stamp).toEqual({ revision: view.appearance.revision, epoch: view.appearance.epoch, catalog: view.catalog.revision });

    const all = ok(await run(genui, "genui component list", {}));
    const onlyAlt = ok(await run(genui, "genui component list", {}, { library: "alt" }));
    const onlyCallable = ok(await run(genui, "genui component list", {}, { callable: true }));
    expect(all.callable).toEqual([...view.active.callable]);
    expect(onlyAlt.components.map((r: { id: string }) => r.id)).toEqual(idsOf(alt));
    expect(onlyCallable.components.every((r: { callable: boolean }) => r.callable)).toBe(true);
    expect(onlyAlt.totals).toEqual(all.totals);
    expect(onlyCallable.totals).toEqual(all.totals);
  });
});

describe("an unavailable library and component, shown as the manager shows them", () => {
  it("library show, component show and --status unavailable, with the server's built-ins", async () => {
    const { genui } = ready();
    const manager = managerHandlers(genui, new Set(BUILTIN_PACKS.map((p) => p.id)))["genui.manager"]();
    const library = ok(await run(genui, "genui library show", { pack: "future" }));
    expect(library.library).toEqual(manager.libraries.find((row) => row.id === "future"));
    expect(library.library).toMatchObject({ available: false, reason: expect.any(String) });
    const shown = ok(await run(genui, "genui component show", { id: "future/x@1" }));
    expect(shown.component).toEqual(manager.components.find((row) => row.id === "future/x@1"));
    expect(shown.component.status).toBe("unavailable");
    const listed = ok(await run(genui, "genui component list", {}, { status: "unavailable" }));
    expect(listed.components.map((row: { id: string }) => row.id)).toEqual(["future/x@1"]);
  });
});

describe("library enable and disable", () => {
  it("write the complete list, plus or minus the libraries, in one revision", async () => {
    const { genui } = ready();
    const before = revision(genui);
    const enabled = ok(await run(genui, "genui library enable", { packs: ["alt"] }));
    expect(libraries(genui)).toEqual(["core", "reports", "custom", "alt"]);
    expect(enabled.preview.gained).toEqual(idsOf(alt));
    expect(enabled.revision).toEqual({ before, after: before + 1 });
    ok(await run(genui, "genui library disable", { packs: ["alt", "custom"] }));
    expect(libraries(genui)).toEqual(["core", "reports"]);
  });

  it("change nothing for a library already on or off, and refuse an unknown one", async () => {
    const { genui } = ready();
    const before = revision(genui);
    expect(ok(await run(genui, "genui library enable", { packs: ["core"] }))).toMatchObject({ changed: false, reason: "core is already on." });
    expect(ok(await run(genui, "genui library disable", { packs: ["alt"] }))).toMatchObject({ changed: false });
    expect(refusal(await run(genui, "genui library enable", { packs: ["nope"] }))).toMatchObject({ exitCode: 1, code: "unknown_pack" });
    expect(revision(genui)).toBe(before);
  });

  it("say the first time that the list is now the person's own, and not after", async () => {
    const { genui } = start(database());
    const first = ok(await run(genui, "genui library enable", { packs: ["alt"] }));
    expect(first.notes).toEqual([expect.stringContaining("Your library list is now your own")]);
    const second = ok(await run(genui, "genui library enable", { packs: ["dash"] }));
    expect(second.notes).toEqual([]);
  });
});

describe("library swap", () => {
  it("swaps distinct libraries in one revision and reports the components gained and lost", async () => {
    const { genui } = ready();
    const before = revision(genui);
    const lostIds = callableOf(genui, reports);
    const swapped = ok(await run(genui, "genui library swap", { old: "reports", new: "alt" }));
    expect(swapped.preview.gained).toEqual(idsOf(alt));
    expect(swapped.preview.lost).toEqual([...lostIds].sort());
    expect(swapped.revision).toEqual({ before, after: before + 1 });
    expect(libraries(genui)).toEqual(["core", "alt", "custom"]);
    expect(await text(genui, "genui library swap", { old: "alt", new: "reports" }, { preview: true })).toMatch(/^Preview at revision \d+:\nGained \(35\): /);
  });

  it("refuses to break a dependant unless told to turn it off in the same change, which outlives the swap", async () => {
    const { genui } = ready();
    choose(genui, { [LIBRARIES_PATH]: ["core", "reports", "custom", "dash", "deep"] });
    const before = revision(genui);
    expect(refusal(await run(genui, "genui library swap", { old: "reports", new: "alt" }))).toMatchObject({
      exitCode: 1,
      code: "broken_dependants",
      message: expect.stringMatching(/: dash\/board@1, deep\/panel@1\.$/),
      hint: expect.stringContaining("--disable-dependants"),
    });
    expect(revision(genui)).toBe(before);

    const swapped = ok(await run(genui, "genui library swap", { old: "reports", new: "alt" }, { "disable-dependants": true }));
    expect(swapped.turnedOff).toEqual(["dash/board@1", "deep/panel@1"]);
    expect(swapped.preview.lost).toEqual(expect.arrayContaining(["dash/board@1", "deep/panel@1"]));
    expect(swapped.preview.broken).toEqual([]);
    expect(swapped.notes).toEqual([
      expect.stringContaining(`bb genui-next theme inherit ${componentPath("dash/board@1")}\`, \`bb genui-next theme inherit ${componentPath("deep/panel@1")}`),
    ]);
    expect(swapped.revision).toEqual({ before, after: before + 1 });

    ok(await run(genui, "genui library swap", { old: "alt", new: "reports" }));
    expect(genui.read().active.entries.get("dash/board@1")!.status).toBe("component-off");
    expect(genui.read().active.entries.get("deep/panel@1")!.status).toBe("component-off");
  });

  it("refuses what cannot be swapped, and names two identical libraries a usage error", async () => {
    const { genui } = ready();
    expect(refusal(await run(genui, "genui library swap", { old: "alt", new: "dash" }))).toMatchObject({ exitCode: 1, code: "not_on" });
    expect(refusal(await run(genui, "genui library swap", { old: "reports", new: "nope" }))).toMatchObject({ exitCode: 1, code: "unknown_pack" });
    expect(refusal(await run(genui, "genui library swap", { old: "reports", new: "core" }))).toMatchObject({ exitCode: 1, code: "already_on" });
    expect(refusal(await run(genui, "genui library swap", { old: "core", new: "core" }))).toMatchObject({ exitCode: 2, code: "usage" });
  });

  it("swaps to an installed library that cannot be used here, gaining nothing, with a warning", async () => {
    const { genui } = ready();
    const swapped = ok(await run(genui, "genui library swap", { old: "custom", new: "future" }));
    expect(swapped.preview.gained).toEqual([]);
    expect(swapped.changed).toBe(true);
    expect(swapped.notes[0]).toMatch(/^Warning: future is installed but cannot be used here \(.+\); it adds nothing\.$/);
  });
});

describe("component bind", () => {
  it("rebinds Table and keeps its identity, membership and the callable count; canonical gives it back", async () => {
    const { genui } = ready();
    const before = genui.read().active;
    const shown = ok(await run(genui, "genui component bind", { id: TABLE, implementation: "reports.table" }, { preview: true }));
    expect(shown).toMatchObject({ alias: "Table", callable: { before: before.counts.callable, after: before.counts.callable } });
    const bound = ok(await run(genui, "genui component bind", { id: TABLE, implementation: "reports.table" }));
    expect(bound.preview).toEqual({ gained: [], lost: [], broken: [], rebound: [TABLE] });
    expect(bound).toMatchObject({ alias: "Table", callable: { before: before.counts.callable, after: before.counts.callable } });
    expect(await text(genui, "genui component bind", { id: TABLE, implementation: "canonical" }, { preview: true })).toContain(
      `Table (${TABLE}): ${before.counts.callable} callable before, ${before.counts.callable} after.`,
    );
    const after = genui.read().active;
    expect(after.entries.get(TABLE)).toMatchObject({ alias: "Table", packId: "core", callable: true, implementation: { implementationId: "reports.table" } });
    expect(after.callable).toEqual(before.callable);
    expect(after.counts.callable).toBe(before.counts.callable);
    expect(genui.read().appearance.layers.base[bindingPath(TABLE)]).toBe("reports.table");

    ok(await run(genui, "genui component bind", { id: TABLE, implementation: "canonical" }));
    expect(bindingPath(TABLE) in genui.read().appearance.layers.base).toBe(false);
    expect(genui.read().active.entries.get(TABLE)!.implementation.implementationId).toBe("core.table");
    expect(ok(await run(genui, "genui component bind", { id: TABLE, implementation: "core.table" }))).toMatchObject({ changed: false });
  });

  it("refuses an unknown component, an implementation it does not list, and one that cannot render here", async () => {
    const { genui } = ready();
    expect(refusal(await run(genui, "genui component bind", { id: "core/nope@1", implementation: "x" }))).toMatchObject({ exitCode: 1, code: "unknown_component" });
    expect(refusal(await run(genui, "genui component bind", { id: TABLE, implementation: "acme.table" }))).toMatchObject({
      exitCode: 1,
      code: "unknown_implementation",
      hint: "Its implementations: core.table, reports.table (or canonical).",
    });
    // An engine update that no longer ships the alternate Table's renderer.
    const db = database();
    start(db);
    const engine = envFor(installed);
    const missing = start(db, installed, false, { ...engine, nativeRenderers: new Set([...engine.nativeRenderers].filter((key) => key !== "reports.table")) }).genui;
    expect(refusal(await run(missing, "genui component bind", { id: TABLE, implementation: "reports.table" }))).toMatchObject({ exitCode: 1, code: "unavailable_implementation" });
  });
});

describe("library remove", () => {
  it("refuses a library others depend on and names them; removes one nothing needs, at its revision", async () => {
    const { genui } = ready();
    expect(refusal(await run(genui, "genui library remove", { pack: "reports" }, { preview: true }))).toMatchObject({
      exitCode: 1,
      code: "has_dependants",
      message: "Components in other libraries depend on reports: dash/board@1 (dash), deep/panel@1 (deep).",
    });
    expect(genui.read().catalog.packs.has("reports")).toBe(true);
    const shown = ok(await run(genui, "genui library remove", { pack: "alt" }, { preview: true }));
    expect(genui.read().catalog.packs.has("alt")).toBe(true);
    const removed = ok(await run(genui, "genui library remove", { pack: "alt" }));
    expect(removed.preview).toEqual(shown.preview);
    expect(removed.preview.packs).toEqual([{ id: "alt", from: 1, to: null }]);
    expect(removed.preview.removed).toEqual(idsOf(alt));
    expect(genui.read().catalog.packs.has("alt")).toBe(false);
  });

  it("refuses a library that ships with the engine", async () => {
    const reserved = start(database(), installed, true);
    expect(refusal(await run(reserved.genui, "genui library remove", { pack: "core" }))).toMatchObject({ exitCode: 1, code: "builtin" });
  });
});

describe("component save and remove", () => {
  const status = (overrides: Partial<CustomDefinition> = {}): CustomDefinition => ({
    name: "status",
    alias: "StatusCard",
    purpose: "Show a status.",
    props: [{ name: "heading", type: { type: "string", maxLength: 100 }, optional: false }],
    template: { use: "Card", props: { title: { input: "heading" }, children: { nodes: [{ use: "core/text@1", props: { label: { value: "Details" } } }] } } },
    examples: [{ title: "Basic", props: { heading: "Build" } }],
    ...overrides,
  });

  it("saves a definition file at the Custom library's revision and removes it again", async () => {
    const { mkdtempSync, writeFileSync, rmSync } = await import("node:fs");
    const { tmpdir } = await import("node:os");
    const { join } = await import("node:path");
    const dir = mkdtempSync(join(tmpdir(), "genui-save-"));
    try {
      writeFileSync(join(dir, "status.json"), JSON.stringify(status()));
      const { genui } = start(database(), [core]);
      const saved = ok(await run(genui, "genui component save", { file: "status.json" }, {}, dir));
      expect(saved).toMatchObject({ changed: true, contractId: "custom/status@1", definitionRevision: 1, preview: { packs: [{ id: "custom", from: null, to: 1 }], added: ["custom/status@1"] } });
      writeFileSync(join(dir, "status.json"), JSON.stringify(status({ purpose: "Show a build status." })));
      expect(ok(await run(genui, "genui component save", { file: "status.json" }, {}, dir))).toMatchObject({ definitionRevision: 2, preview: { packs: [{ id: "custom", from: 1, to: 2 }] } });
      expect(refusal(await run(genui, "genui component remove", { id: "core/card@1" }))).toMatchObject({ exitCode: 1, code: "not_custom" });
      expect(refusal(await run(genui, "genui component remove", { id: "custom/nope@1" }))).toMatchObject({ exitCode: 1, code: "unknown_component" });
      expect(ok(await run(genui, "genui component remove", { id: "custom/status@1" }))).toMatchObject({ changed: true, preview: { removed: ["custom/status@1"] } });
      writeFileSync(join(dir, "broken.json"), "{");
      expect(refusal(await run(genui, "genui component save", { file: "broken.json" }, {}, dir))).toMatchObject({ exitCode: 1, code: "invalid" });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("refuses a save whose file changed after --preview, writing nothing, and the hint's token commits the file as it is now", async () => {
    const { mkdtempSync, writeFileSync, rmSync } = await import("node:fs");
    const { tmpdir } = await import("node:os");
    const { join } = await import("node:path");
    const dir = mkdtempSync(join(tmpdir(), "genui-save-"));
    try {
      writeFileSync(join(dir, "status.json"), JSON.stringify(status()));
      const { genui } = start(database(), [core]);
      const token = ok(await run(genui, "genui component save", { file: "status.json" }, { preview: true }, dir)).token as string;
      // Same contract, same effect on the catalog: only the definition differs.
      writeFileSync(join(dir, "status.json"), JSON.stringify(status({ purpose: "Show a build status." })));
      const refused = refusal(await run(genui, "genui component save", { file: "status.json" }, { expect: token }, dir));
      expect(refused).toMatchObject({ exitCode: 1, code: "conflict_effect", hint: expect.stringMatching(/^To commit this effect instead: --expect [A-Za-z0-9_-]+$/) });
      expect(genui.read().catalog.packs.has("custom")).toBe(false);
      const fresh = refused.hint!.slice("To commit this effect instead: --expect ".length);
      expect(ok(await run(genui, "genui component save", { file: "status.json" }, { expect: fresh }, dir))).toMatchObject({ changed: true, definitionRevision: 1 });
      expect(genui.read().catalog.contracts.get("custom/status@1")!.descriptor.purpose).toBe("Show a build status.");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("--preview and --expect", () => {
  const swap = { old: "reports", new: "alt" };
  const tokenOf = async (genui: GenuiService, positionals = swap, options: Record<string, unknown> = {}) =>
    ok(await run(genui, "genui library swap", positionals, { ...options, preview: true })).token as string;

  it("commits exactly what the preview showed, and the preview changes nothing", async () => {
    const { genui } = ready();
    const before = revision(genui);
    const shown = ok(await run(genui, "genui library swap", swap, { preview: true }));
    expect(revision(genui)).toBe(before);
    const done = ok(await run(genui, "genui library swap", swap, { expect: shown.token }));
    expect(done.preview).toEqual(shown.preview);
    expect(done.revision).toEqual({ before, after: before + 1 });
  });

  it("refuses after a restart: the epoch is new", async () => {
    const { db, genui } = ready();
    const token = await tokenOf(genui);
    const restarted = start(db).genui;
    const before = revision(restarted);
    expect(refusal(await run(restarted, "genui library swap", swap, { expect: token }))).toMatchObject({ exitCode: 1, code: "conflict_epoch" });
    expect(revision(restarted)).toBe(before);
  });

  it("refuses after another write touched the same path", async () => {
    const { genui } = ready();
    const token = await tokenOf(genui);
    choose(genui, { [LIBRARIES_PATH]: ["core", "reports", "custom", "dash"] });
    const before = revision(genui);
    expect(refusal(await run(genui, "genui library swap", swap, { expect: token, "disable-dependants": true }))).toMatchObject({
      exitCode: 1,
      code: "conflict_path",
      message: expect.stringContaining(LIBRARIES_PATH),
    });
    expect(revision(genui)).toBe(before);
  });

  it("refuses when the effect moved without touching the path, with a token that then commits the new effect", async () => {
    const { genui } = ready();
    const token = await tokenOf(genui);
    choose(genui, { [componentPath("alt/a@1")]: false });
    const before = revision(genui);
    const refused = refusal(await run(genui, "genui library swap", swap, { expect: token }));
    expect(refused).toMatchObject({ exitCode: 1, code: "conflict_effect", hint: expect.stringMatching(/^To commit this effect instead: --expect [A-Za-z0-9_-]+$/) });
    expect(revision(genui)).toBe(before);
    const fresh = refused.hint!.slice("To commit this effect instead: --expect ".length);
    expect(ok(await run(genui, "genui library swap", swap, { expect: fresh })).preview.gained).toEqual(["alt/b@1", "alt/c@1"]);
  });

  it("refuses a catalog write once the library moved, and a malformed or foreign token as usage", async () => {
    const { genui } = ready();
    const token = ok(await run(genui, "genui library remove", { pack: "alt" }, { preview: true })).token as string;
    expect(token.length).toBeLessThanOrEqual(MAX_TOKEN_LENGTH);
    expect(token).toMatch(/^[A-Za-z0-9_-]{16,1024}$/);
    const moved = genui.changeCatalog([{ op: "install", pack: { ...alt, revision: 2, name: "Alt, revised" }, expected: 1 }]);
    expect(moved).toMatchObject({ ok: true, changed: true });
    expect(refusal(await run(genui, "genui library remove", { pack: "alt" }, { expect: token }))).toMatchObject({ exitCode: 1, code: "conflict_pack" });
    expect(genui.read().catalog.packs.has("alt")).toBe(true);
    expect(refusal(await run(genui, "genui library swap", swap, { expect: token }))).toMatchObject({ exitCode: 2, code: "usage" });
    expect(refusal(await run(genui, "genui library swap", swap, { expect: "not-a-token" }))).toMatchObject({ exitCode: 2, code: "usage" });
  });

  it("digests the same change and effect alike whatever the order of their lists, and a different one differently", () => {
    const change = { set: { [LIBRARIES_PATH]: ["core", "alt"] }, inherit: [] };
    const effect = { gained: ["alt/a@1", "alt/b@1"], lost: ["reports/view-00@1"], broken: [], rebound: [] };
    const same = effectDigest({ inherit: [], set: { [LIBRARIES_PATH]: ["core", "alt"] } }, { ...effect, gained: ["alt/b@1", "alt/a@1"] });
    expect(same).toBe(effectDigest(change, effect));
    expect(effectDigest(change, { ...effect, gained: ["alt/a@1"] })).not.toBe(effectDigest(change, effect));
    expect(effectDigest({ ...change, inherit: [componentPath("alt/a@1")] }, effect)).not.toBe(effectDigest(change, effect));
  });

  it("keeps a selection token inside the runner's pattern", async () => {
    const { genui } = ready();
    const token = await tokenOf(genui);
    expect(token).toMatch(/^[A-Za-z0-9_-]{16,1024}$/);
    expect(decodeToken(token, "selection").basis.revision).toBe(revision(genui));
  });
});

describe("a race inside one call", () => {
  it("is a conflict: nothing of this call is written and nothing is retried", async () => {
    const { genui } = ready();
    let raced = false;
    const racing: GenuiService = {
      ...genui,
      write: (change) => {
        if (!raced) {
          raced = true;
          choose(genui, { [LIBRARIES_PATH]: ["core", "reports"] });
        }
        return genui.write(change);
      },
    };
    const before = revision(genui);
    expect(refusal(await run(racing, "genui library swap", swap()))).toMatchObject({ exitCode: 1, code: "conflict_path", hint: "Run it again to review the new preview." });
    expect(revision(genui)).toBe(before + 1);
    expect(libraries(genui)).toEqual(["core", "reports"]);
    function swap() {
      return { old: "reports", new: "alt" };
    }
  });
});

describe("after a swap, a binding and a restart", () => {
  it("the CLI and the manager's answer agree on the callable IDs, the bindings and the stored choices", async () => {
    const { db, genui } = ready();
    ok(await run(genui, "genui component bind", { id: TABLE, implementation: "reports.table" }));
    ok(await run(genui, "genui library swap", { old: "custom", new: "alt" }));
    const restarted = start(db).genui;
    const view = restarted.read();
    const answer = projectActiveSet(view, []);
    const listed = ok(await run(restarted, "genui component list", {}));
    const managerIds = [...answer.callable, ...answer.recipes].map((c) => c.id);
    expect([...listed.callable].sort()).toEqual(managerIds.sort());
    expect(listed.bindings).toEqual({ [TABLE]: "reports.table" });
    expect(answer.callable.find((c) => c.id === TABLE)!.rendererKey).toBe("reports.table");
    expect(listed.components.find((r: { id: string }) => r.id === TABLE)).toMatchObject({ implementation: "reports.table", requested: "reports.table" });
    expect(view.appearance.layers.base[LIBRARIES_PATH]).toEqual(["core", "reports", "alt"]);
    expect(ok(await run(restarted, "genui library list", {})).libraries.filter((r: { on: boolean }) => r.on).map((r: { id: string }) => r.id).sort()).toEqual(["alt", "core", "reports"]);
  });
});
