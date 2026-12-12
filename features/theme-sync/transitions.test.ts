// Theme transitions end to end: the S04 fixture packages served through the
// shared preset server, their clips staged for real by the 29.3 stager, the
// service driving each step. The transition table (T1–T9), the decision 7
// rows, and the ordering rows the interleaving table in sync.test.ts leaves
// to this file (7–9, 12–16, 18, 19, 21, 25, 26).
//
// Dawn is theme A (glass 0.2, opacity 0.9, its clip dawn.png), dusk is theme B
// (glass 0.7, opacity 0.6, fit contain, its clip dusk.png); dusk-malformed is a
// palette whose preset is invalid. Staging reads real files, so each step
// waits for the service in real time as well as on the fake clock.
import { mkdirSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { AppearanceView } from "../appearance/store";
import { MAX_LIBRARY_ENTRIES } from "../background/model";
import { withContent } from "../background/content-store";
import { assetIdentity } from "../contract/digest";
import { declarationsOf, resolveRoles } from "../fonts/resolve";
import { woff2 } from "../fonts/test-helpers";
import { disposeFixtures, loadFixture, type FixtureSupplier } from "./fixture-supplier";
import { cleanupWorlds, settle, world, type World, type WorldOptions } from "./harness";

/** Every scene a test made, checked after the test: the panels converge on the head. */
const scenes: Scene[] = [];

afterEach(async () => {
  try {
    for (const s of scenes.splice(0)) {
      if (!s.w.db.open || s.w.sync.state().phase === "stopped") continue;
      // Suppliers answer again, so the tick's own runs can end; then one poll tick: whatever the test
      // wrote last (an edit, an inherit) has been signalled by then.
      for (const supplier of [s.dawn, s.dusk]) {
        supplier.mode = "serve";
        supplier.onCall = null;
      }
      s.w.bb.gate?.release();
      s.w.bb.gate = null;
      await s.w.clock.ticks(1);
      await steady(s.w);
      const head = s.w.head();
      expect(s.w.signals.at(-1), "the last signal names the head").toEqual({ seq: head.seq, epoch: head.epoch });
    }
  } finally {
    cleanupWorlds();
    await disposeFixtures();
  }
});

const LOADER = "genui.components.core/loader@1";
const CARD = "genui.components.core/card@1";

interface Scene {
  w: World;
  dawn: FixtureSupplier;
  dusk: FixtureSupplier;
  A: string;
  B: string;
  /** dusk-malformed: B's package, a palette whose preset is invalid. */
  Bbad: string;
}

/** A world with both fixture packages loaded, staging for real; nothing selected yet. */
async function scene(options: WorldOptions = {}): Promise<Scene> {
  const w = world({ ...options, stage: true });
  const dawn = await loadFixture(w, "dawn");
  const dusk = await loadFixture(w, "dusk");
  const s = { w, dawn, dusk, A: dawn.palette("dawn"), B: dusk.palette("dusk"), Bbad: dusk.palette("dusk-malformed") };
  scenes.push(s);
  return s;
}

/** Real-time bound for one wait; the file's limit is the integration project's. */
const WAIT_MS = 10_000;

/** Waits until the service is between observations: nothing observing or running, twice in a row. */
async function steady(w: World): Promise<void> {
  let quiet = 0;
  for (const deadline = Date.now() + WAIT_MS; Date.now() < deadline; ) {
    await settle();
    const phase = w.sync.state().phase;
    quiet = phase === "observing" || phase === "running" ? 0 : quiet + 1;
    if (quiet >= 2) return;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw new Error(`the service did not settle (phase ${w.sync.state().phase})`);
}

/** Waits in real time until `check` holds (a run blocked on a fixture call, say). */
async function until(check: () => boolean, what: string): Promise<void> {
  for (const deadline = Date.now() + WAIT_MS; Date.now() < deadline; ) {
    await settle();
    if (check()) return;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw new Error(`timed out waiting for ${what}`);
}

/** The person selects a palette; BB raises the config event. */
async function select(s: Scene, palette: string): Promise<void> {
  s.w.bb.select(palette);
  await steady(s.w);
}

async function start(s: Scene, palette: string): Promise<void> {
  s.w.bb.select(palette, { silent: true });
  await s.w.start();
  await steady(s.w);
}

/** A supplier change BB announces with system:changed. */
async function supplierChanged(s: Scene): Promise<void> {
  s.w.bb.emit("system:changed");
  await steady(s.w);
}

/** preset.get calls for a local palette, counted before any gate. */
const asked = (s: Scene, localId: string) => s.w.bb.presetCalls.filter((id) => id === localId).length;
const leaf = (head: AppearanceView, path: string) => ({ value: head.values[path], source: head.sources[path] });
const libraryRows = (w: World) => w.db.prepare("SELECT count(*) FROM background_media").pluck().get() as number;
const revisions = (w: World) => w.db.prepare("SELECT count(*) FROM appearance_revision").pluck().get() as number;
const presetGlass = (s: Scene, supplier: FixtureSupplier, localId: string, glass: number) => {
  const preset = supplier.preset(localId) as { settings: { background: Record<string, unknown> } };
  preset.settings.background.glass = glass;
  supplier.writePreset(localId, preset);
};
/** Adds generative UI settings to a fixture preset (served after the next reload or update). */
function withGenui(supplier: FixtureSupplier, localId: string, genui: Record<string, unknown>): void {
  const preset = supplier.preset(localId) as { settings: Record<string, unknown> };
  preset.settings.genui = genui;
  supplier.writePreset(localId, preset);
}

/** Shipped dawn, field by field: its preset's values, its clip, no edits. */
function expectShippedDawn(s: Scene, head = s.w.head()): void {
  expect(head.activation).toMatchObject({ identity: s.dawn.identity("dawn") });
  expect(head.activation?.failure).toBeUndefined();
  expect(head.layers.edits).toEqual({});
  expect(leaf(head, "background.glass")).toEqual({ value: 0.2, source: "preset" });
  expect(leaf(head, "background.opacity")).toEqual({ value: 0.9, source: "preset" });
  expect(head.activation?.assets?.clip?.outcome).toMatch(/^(promoted|reused)$/);
  expect(head.sources["background.media"]).toBe("preset");
}

describe("transitions (T1–T9)", () => {
  it("T1: apply A; edit glass; update A with the same glass plus a new loader: only the loader changes, glass stays the edit", async () => {
    const s = await scene();
    await start(s, s.A);
    s.w.edit({ "background.glass": 0.5 });
    const before = s.w.head();
    withGenui(s.dawn, "dawn", { components: { "core/loader@1": true } });
    await s.dawn.update("1.1.0");
    await supplierChanged(s);
    const after = s.w.head();
    expect(after.revision).toBe(before.revision + 1);
    expect(leaf(after, "background.glass")).toEqual({ value: 0.5, source: "edit" });
    expect(leaf(after, LOADER)).toEqual({ value: true, source: "preset" });
    const changed = Object.keys(after.values).filter((path) => JSON.stringify(after.values[path]) !== JSON.stringify(before.values[path]));
    expect(changed).toEqual([LOADER]);
    expect(after.layers.edits).toEqual({ "background.glass": 0.5 });
    expect(after.activation?.supplier).toMatchObject({ version: "1.1.0" });
    expect(after.activation?.digest).not.toBe(before.activation?.digest);
  });

  it("T2: A→B→A with B never published: shipped A; an edit made after A's claim is carried", async () => {
    const s = await scene();
    await start(s, s.A);
    s.w.edit({ "background.glass": 0.5 });
    const gate = s.w.bb.hold();
    s.w.bb.select(s.B);
    await until(() => asked(s, "dusk") === 1, "B's fetch");
    s.w.bb.select(s.A);
    await until(() => s.w.bb.presetCalls.filter((id) => id === "dawn").length === 2, "A's second fetch");
    expect(s.w.head().switchPending).toBe(true);
    // After A's claim, before its publish: this edit is carried over the retirement.
    s.w.edit({ "background.fit": "contain" });
    gate.release();
    s.w.bb.gate = null;
    await steady(s.w);
    const head = s.w.head();
    expect(head.switchPending).toBe(false);
    expect(head.activation).toMatchObject({ identity: s.dawn.identity("dawn") });
    expect(leaf(head, "background.glass")).toEqual({ value: 0.2, source: "preset" });
    expect(head.layers.edits).toEqual({ "background.fit": "contain" });
    expect(s.dusk.calls).toEqual(["dusk"]);
  });

  it("T2: A→B→A with B published: shipped A; B's edits retired", async () => {
    const s = await scene();
    await start(s, s.A);
    s.w.edit({ "background.glass": 0.5 });
    await select(s, s.B);
    expect(leaf(s.w.head(), "background.glass")).toEqual({ value: 0.7, source: "preset" });
    s.w.edit({ "background.opacity": 0.3 });
    await select(s, s.A);
    expectShippedDawn(s);
  });

  it("T2: A→B(failed)→A: shipped A", async () => {
    const s = await scene();
    await start(s, s.A);
    s.w.edit({ "background.glass": 0.5 });
    await select(s, s.Bbad);
    expect(s.w.head().activation).toMatchObject({ identity: s.dusk.identity("dusk-malformed"), failure: { reason: "supplier" } });
    await select(s, s.A);
    expectShippedDawn(s);
  });

  it("T3: A→plain folds what was requested: the preset's values and the clip's library entry, not a fallback", async () => {
    const s = await scene();
    await start(s, s.A);
    const media = s.w.head().values["background.media"];
    expect(typeof media).toBe("string");
    await select(s, "default");
    const head = s.w.head();
    expect(head.activation).toBeNull();
    expect(head.layers.base).toMatchObject({ "background.glass": 0.2, "background.opacity": 0.9, "background.media": media });
    expect(leaf(head, "background.media")).toEqual({ value: media, source: "base" });
  });

  it("T3 (fonts): a font role requesting a system family the device lacks folds that family, not the device's fallback", async () => {
    // No device has this family; the fold resolves on the server, where no device constraint applies.
    const absent = "Fixture Absent Mono";
    const s = await scene();
    const preset = s.dawn.preset("dawn") as { settings: Record<string, unknown> };
    preset.settings.fonts = { mono: absent };
    s.dawn.writePreset("dawn", { ...preset, fonts: [{ family: absent, system: true }] });
    await s.dawn.reload();
    await start(s, s.A);
    expect(leaf(s.w.head(), "fonts.mono")).toEqual({ value: absent, source: "preset" });
    const active = resolveRoles(s.w.db, { roles: { sans: null, mono: absent, terminal: null }, ...declarationsOf(s.w.head()), pluginId: "genui-next" });
    expect(active.mono).toEqual({ kind: "system", family: absent, declared: true });
    await select(s, "default");
    const head = s.w.head();
    expect(head.activation).toBeNull();
    expect(leaf(head, "fonts.mono")).toEqual({ value: absent, source: "base" });
    expect(head.layers.base["fonts.library"]).toEqual([{ family: absent, system: true }]);
    // The folded head still asks for the theme's system family; only the device falls back, when it draws.
    // With no theme active, nothing claims the family is the theme's.
    const roles = resolveRoles(s.w.db, {
      roles: { sans: head.values["fonts.sans"] as string | null, mono: head.values["fonts.mono"] as string | null, terminal: null },
      ...declarationsOf(head),
      pluginId: "genui-next",
    });
    expect(roles.mono).toEqual({ kind: "system", family: absent, declared: false });
  });

  it("Retry with a second asset slot (fonts): only the failed asset is read again; the other answers from its memo", async () => {
    const s = await scene();
    const clip = join(s.dawn.dir, "assets", "dawn.png");
    const clipBytes = readFileSync(clip);
    rmSync(clip);
    const font = join(s.dawn.dir, "fonts", "dawn-sans.woff2");
    const sans = woff2(1500, 11);
    mkdirSync(join(s.dawn.dir, "fonts"));
    writeFileSync(font, sans);
    // A whole second, so the stamp's nanoseconds come back exactly.
    utimesSync(font, 1_700_000_000, 1_700_000_000);
    s.dawn.writePreset("dawn", {
      ...s.dawn.preset("dawn"),
      fonts: [{ family: "Dawn Sans", files: [{ file: "./fonts/dawn-sans.woff2", weight: 400, style: "normal" }] }],
    });
    await s.dawn.reload();
    await start(s, s.A);
    expect(s.w.head().activation?.assets).toMatchObject({
      clip: { outcome: "not_found" },
      "fonts/0/0": { outcome: "promoted", identity: assetIdentity(sans) },
    });

    // The clip is back. The font's file now holds other bytes under the same stamp (size, mtime, inode):
    // only reading the file can tell, so the font's outcome shows whether it was read.
    writeFileSync(clip, clipBytes);
    const stamp = () => {
      const info = statSync(font, { bigint: true });
      return [info.size, info.mtimeNs, info.ino];
    };
    const before = stamp();
    const other = woff2(1500, 13);
    expect(other.length).toBe(sans.length);
    writeFileSync(font, other);
    utimesSync(font, 1_700_000_000, 1_700_000_000);
    expect(stamp()).toEqual(before);

    const log = s.w.stageLog.length;
    s.w.clock.t += 1_000;
    expect(await s.w.sync.request("retry")).toEqual({ kind: "ran", outcome: { kind: "published" } });
    const head = s.w.head();
    expect(head.activation?.assets).toMatchObject({
      clip: { outcome: "promoted" },
      "fonts/0/0": { outcome: "reused", identity: assetIdentity(sans) },
    });
    expect((head.values["fonts.library"] as Array<{ files: Array<{ content: unknown }> }>)[0]!.files[0]!.content).toBe(assetIdentity(sans));
    expect(s.w.stageLog.slice(log)).toEqual(["fetched", "font:library"]);
  });

  it("T4: inherit under A deletes the edit (preset shows); under plain the base leaf (default shows); a personal path the choice (the suggestion shows)", async () => {
    const s = await scene();
    withGenui(s.dawn, "dawn", { components: { "core/card@1": true } });
    await s.dawn.reload();
    await start(s, s.A);
    s.w.edit({ "background.glass": 0.5, [CARD]: false });
    expect(leaf(s.w.head(), CARD)).toEqual({ value: false, source: "base" });
    const inherit = (paths: string[]) => s.w.store.transact((tx) => tx.write({ expected: null, inherit: paths, cause: "edit" })).value;
    // Under A: the edit goes, the preset shows. (fonts.mono in the design; the font leaves arrive with S07.)
    expect(inherit(["background.glass"])).toEqual({ ok: true, changed: true });
    expect(leaf(s.w.head(), "background.glass")).toEqual({ value: 0.2, source: "preset" });
    // A personal choice: the base entry goes, the theme's suggestion shows.
    expect(inherit([CARD])).toEqual({ ok: true, changed: true });
    expect(leaf(s.w.head(), CARD)).toEqual({ value: true, source: "preset" });
    // Under plain: the folded base leaf goes, the default shows.
    await select(s, "default");
    expect(leaf(s.w.head(), "background.opacity")).toEqual({ value: 0.9, source: "base" });
    expect(inherit(["background.opacity"])).toEqual({ ok: true, changed: true });
    expect(leaf(s.w.head(), "background.opacity")).toEqual({ value: 1, source: "default" });
  });

  it("T5: reapply clears the edits and keeps personal choices; with the supplier timing out nothing changes and the reason is reported", async () => {
    const s = await scene();
    await start(s, s.A);
    s.w.edit({ "background.glass": 0.5, [LOADER]: true });
    const reply = await s.w.sync.request("reapply");
    expect(reply).toEqual({ kind: "ran", outcome: { kind: "published" } });
    let head = s.w.head();
    expect(head.layers.edits).toEqual({});
    expect(leaf(head, "background.glass")).toEqual({ value: 0.2, source: "preset" });
    expect(leaf(head, LOADER)).toEqual({ value: true, source: "base" });

    s.w.edit({ "background.glass": 0.5 });
    const before = s.w.head();
    s.dawn.mode = "hang";
    const pending = s.w.sync.request("reapply");
    await until(() => asked(s, "dawn") === 3, "the reapply's fetch");
    await s.w.clock.advance(10_000);
    const timedOut = await pending;
    expect(timedOut).toMatchObject({ kind: "ran", outcome: { kind: "failed", reason: "timeout", retryable: true, committed: false } });
    head = s.w.head();
    expect([head.revision, head.layers.edits]).toEqual([before.revision, { "background.glass": 0.5 }]);
    expect(s.w.sync.state().lastError).toMatchObject({ reason: "timeout" });
  });

  it("T6: A's clip fails; edit glass; Retry with the clip fixed promotes it and keeps the edit; Retry still failing is a no-op", async () => {
    const s = await scene();
    const clip = join(s.dawn.dir, "assets", "dawn.png");
    const bytes = readFileSync(clip);
    rmSync(clip);
    await start(s, s.A);
    let head = s.w.head();
    expect(head.activation?.assets?.clip).toMatchObject({ outcome: "not_found" });
    expect(leaf(head, "background.media")).toEqual({ value: null, source: "fallback" });
    expect(leaf(head, "background.glass")).toEqual({ value: 0.2, source: "preset" });
    s.w.edit({ "background.glass": 0.5 });

    // Still missing: the same failure, so the digest is the same: a no-op.
    const still = s.w.head();
    expect(await s.w.sync.request("retry")).toEqual({ kind: "ran", outcome: { kind: "unchanged" } });
    expect(s.w.head().revision).toBe(still.revision);

    writeFileSync(clip, bytes);
    s.w.clock.t += 1_000;
    expect(await s.w.sync.request("retry")).toEqual({ kind: "ran", outcome: { kind: "published" } });
    head = s.w.head();
    expect(head.activation?.assets?.clip?.outcome).toBe("promoted");
    expect(head.sources["background.media"]).toBe("preset");
    expect(head.activation?.digest).not.toBe(still.activation?.digest);
    expect(head.activation?.appliedAt).toBeGreaterThan(still.activation!.appliedAt!);
    expect(leaf(head, "background.glass")).toEqual({ value: 0.5, source: "edit" });
    expect(libraryRows(s.w)).toBe(1);
  });

  it("T6 (library full): A's clip cannot be promoted; Retry once a slot frees reads the clip again and promotes it, the edit kept", async () => {
    const s = await scene();
    for (let index = 0; index < MAX_LIBRARY_ENTRIES; index += 1) {
      const bytes = Buffer.from(`entry ${index}`);
      s.w.store.transact((tx) => {
        s.w.db
          .prepare(
            `INSERT INTO background_media (id, name, kind, mime, size, bytes, source, source_url, created_at, content_hash)
             VALUES (?, 'entry', 'image', 'image/png', ?, ?, 'upload', NULL, ?, ?)`,
          )
          .run(`e${index.toString(16).padStart(23, "0")}`, bytes.length, bytes, index, assetIdentity(bytes));
        tx.bumpSeq();
      });
    }
    await start(s, s.A);
    expect(s.w.head().activation?.assets?.clip).toMatchObject({ outcome: "full" });
    s.w.edit({ "background.glass": 0.5 });
    // Frees a slot as removing an entry does: through the content store, which drops what it held.
    s.w.db.transaction(() => withContent(s.w.db, (c) => c.removeLibrary(`e${"0".repeat(23)}`)))();
    s.w.clock.t += 1_000;
    expect(await s.w.sync.request("retry")).toEqual({ kind: "ran", outcome: { kind: "published" } });
    const head = s.w.head();
    expect(head.activation?.assets?.clip?.outcome).toBe("promoted");
    expect(leaf(head, "background.glass")).toEqual({ value: 0.5, source: "edit" });
    // The failed asset is read from its source again, not answered from the staged copy.
    expect(s.w.stageLog).toEqual(["fetched", "fetched"]);
  });

  it("T7: unknown_method with the supplier running and the same fingerprint before and after: plain, the fold", async () => {
    const s = await scene();
    await start(s, s.A);
    s.dawn.mode = "unknown_method";
    await s.dawn.reload();
    await supplierChanged(s);
    const head = s.w.head();
    expect(head.activation).toBeNull();
    expect(head.claim).toBe(s.dawn.identity("dawn"));
    expect(head.layers.base).toMatchObject({ "background.glass": 0.2 });
  });

  it("T7: unknown_method while plugins.list shows the supplier starting: not ready, no fetch, nothing folded", async () => {
    const s = await scene();
    await start(s, s.A);
    const calls = s.dawn.calls.length;
    s.dawn.mode = "unknown_method";
    s.w.bb.setPlugin(s.dawn.pluginId, { status: "starting", rootDir: s.dawn.dir, updatedAt: "2026-12-01T00:01:00.000Z" });
    await supplierChanged(s);
    await s.w.clock.ticks(3);
    expect(s.dawn.calls.length).toBe(calls);
    expectShippedDawn(s);
    expect(s.w.sync.state().phase).toBe("waiting_supplier");
  });

  it("T7: the reload begins between the observation and the call: the re-read differs, so supplier_unreachable, nothing folded, a retry", async () => {
    const s = await scene();
    await start(s, s.A);
    s.w.edit({ "background.glass": 0.5 });
    s.dawn.mode = "unknown_method";
    s.dawn.onCall = () => {
      s.dawn.onCall = null;
      s.w.bb.setPlugin(s.dawn.pluginId, { status: "starting", rootDir: s.dawn.dir, updatedAt: "2026-12-01T00:02:00.000Z" });
    };
    await s.dawn.reload();
    await supplierChanged(s);
    const head = s.w.head();
    expect(head.activation).toMatchObject({ identity: s.dawn.identity("dawn") });
    expect(head.activation?.failure).toBeUndefined();
    expect(head.layers.edits).toEqual({ "background.glass": 0.5 });
    expect(s.w.sync.state()).toMatchObject({ phase: "waiting_retry", lastError: { reason: "supplier_unreachable" } });
  });

  it("T8: a same-theme refresh times out: the snapshot and edits kept, a retry scheduled", async () => {
    const s = await scene();
    await start(s, s.A);
    s.w.edit({ "background.glass": 0.5 });
    const before = s.w.head();
    s.dawn.mode = "hang";
    await s.dawn.update("1.1.0");
    s.w.bb.emit("system:changed");
    await until(() => asked(s, "dawn") === 2, "the refresh's fetch");
    await s.w.clock.advance(10_000);
    await steady(s.w);
    const head = s.w.head();
    expect([head.revision, head.layers.edits, head.activation?.digest]).toEqual([before.revision, { "background.glass": 0.5 }, before.activation?.digest]);
    expect(s.w.sync.state()).toMatchObject({ phase: "waiting_retry", retry: { attempt: 1 }, lastError: { reason: "timeout" } });
  });

  it("T8: a new theme B fails (its package reports the preset invalid): a failed activation, the base shows, A's edits retired, no retry until an update or Retry", async () => {
    const s = await scene();
    await start(s, s.A);
    s.w.edit({ "background.glass": 0.5 });
    await select(s, s.Bbad);
    const head = s.w.head();
    expect(head.activation).toMatchObject({ identity: s.dusk.identity("dusk-malformed"), failure: { reason: "supplier" } });
    expect(head.layers.preset).toBeNull();
    expect(head.layers.edits).toEqual({});
    expect(leaf(head, "background.glass")).toEqual({ value: 0, source: "default" });
    const calls = s.dusk.calls.length;
    await s.w.clock.ticks(10);
    expect(s.dusk.calls.length).toBe(calls);
    expect(s.w.sync.state().retry).toBeNull();
    // An update (a new fingerprint) runs it again.
    await s.dusk.update("1.0.1");
    await supplierChanged(s);
    expect(s.dusk.calls.length).toBe(calls + 1);
    // So does Retry.
    expect(await s.w.sync.request("retry")).toMatchObject({ kind: "ran", outcome: { kind: "failed", reason: "supplier" } });
    expect(s.dusk.calls.length).toBe(calls + 2);
  });

  it("T8: A→B→A, B never published, A's return times out: A's layers and edits kept, switching, retried; the later success restores shipped A", async () => {
    const s = await scene();
    await start(s, s.A);
    s.w.edit({ "background.glass": 0.5 });
    const before = s.w.head();
    s.dusk.mode = "hang";
    s.w.bb.select(s.B);
    await until(() => asked(s, "dusk") === 1, "B's fetch");
    s.dawn.mode = "hang";
    s.w.bb.select(s.A);
    await until(() => asked(s, "dawn") === 2, "A's fetch");
    await s.w.clock.advance(10_000);
    await steady(s.w);
    let head = s.w.head();
    expect(head.revision).toBe(before.revision);
    expect(head.layers.edits).toEqual({ "background.glass": 0.5 });
    expect(head.switchPending).toBe(true);
    expect(s.w.sync.state()).toMatchObject({ phase: "waiting_retry", lastError: { reason: "timeout" } });
    s.dawn.mode = "serve";
    await s.w.clock.advance(2_000);
    await steady(s.w);
    head = s.w.head();
    expect(head.switchPending).toBe(false);
    expectShippedDawn(s, head);
  });

  it("T9: A reloads for 25 s, then is updated (removed and re-added), BB reporting default meanwhile: the edit survives, no plain claim; a true uninstall folds after 60 s", async () => {
    const s = await scene();
    await start(s, s.A);
    s.w.edit({ "background.glass": 0.5 });
    const claims = () => s.w.db.prepare("SELECT generation FROM appearance_head WHERE id = 1").pluck().get() as number;
    const generation = claims();
    // The reload: starting, BB names default.
    s.w.bb.setPlugin(s.dawn.pluginId, { status: "starting", rootDir: s.dawn.dir });
    s.w.bb.select("default");
    await steady(s.w);
    await s.w.clock.ticks(2);
    expect(s.w.sync.state().phase).toBe("holding");
    await s.dawn.reload();
    s.w.bb.select(s.A);
    await s.w.clock.ticks(1);
    await steady(s.w);
    expect(leaf(s.w.head(), "background.glass")).toEqual({ value: 0.5, source: "edit" });
    // The update: removed, then re-added with a new version, default reported meanwhile.
    s.w.bb.setPlugin(s.dawn.pluginId, null);
    s.w.bb.select("default");
    await s.w.clock.ticks(3);
    expect(s.w.sync.state().phase).toBe("holding");
    await s.dawn.update("1.1.0");
    s.w.bb.select(s.A);
    s.w.bb.emit("system:changed");
    await steady(s.w);
    await s.w.clock.ticks(1);
    await steady(s.w);
    let head = s.w.head();
    expect(head.activation?.supplier).toMatchObject({ version: "1.1.0" });
    expect(leaf(head, "background.glass")).toEqual({ value: 0.5, source: "edit" });
    expect(head.claim).toBe(s.dawn.identity("dawn"));
    // No claim of plain:default while held: the two claims are A's refreshes (the reload's and the update's fingerprints).
    expect(claims()).toBe(generation + 2);
    // A true uninstall: held for 60 s, then the fold.
    s.w.bb.setPlugin(s.dawn.pluginId, null);
    s.w.bb.select("default");
    await s.w.clock.ticks(5);
    expect(s.w.head().activation).toMatchObject({ identity: s.dawn.identity("dawn") });
    await s.w.clock.ticks(2);
    await steady(s.w);
    head = s.w.head();
    expect(head.activation).toBeNull();
    expect(head.claim).toBe("plain:default");
    expect(leaf(head, "background.glass")).toEqual({ value: 0.5, source: "base" });
  });
});

describe("decision 7: a personal choice stays in the base", () => {
  async function chosen(): Promise<Scene> {
    const s = await scene();
    withGenui(s.dawn, "dawn", { components: { "core/card@1": true } });
    await s.dawn.reload();
    await start(s, s.A);
    s.w.edit({ [LOADER]: true });
    expect(s.w.head().layers.base).toMatchObject({ [LOADER]: true });
    return s;
  }

  it("7: a component chosen under A survives A→B, A→B→A and reapply", async () => {
    const s = await chosen();
    await select(s, s.B);
    expect(leaf(s.w.head(), LOADER)).toEqual({ value: true, source: "base" });
    await select(s, s.A);
    expect(leaf(s.w.head(), LOADER)).toEqual({ value: true, source: "base" });
    expect(await s.w.sync.request("reapply")).toEqual({ kind: "ran", outcome: { kind: "published" } });
    expect(leaf(s.w.head(), LOADER)).toEqual({ value: true, source: "base" });
  });

  it("7a: A→plain keeps the choice, and folds A's suggestion too (Q1a), recorded as kept from A", async () => {
    const s = await chosen();
    expect(leaf(s.w.head(), CARD)).toEqual({ value: true, source: "preset" });
    await select(s, "default");
    const head = s.w.head();
    expect(leaf(head, LOADER)).toEqual({ value: true, source: "base" });
    expect(leaf(head, CARD)).toEqual({ value: true, source: "base" });
    expect(s.w.store.lastFold()).toMatchObject({ from: s.dawn.identity("dawn"), personal: [CARD] });
  });

  it("7b: a failed activation and Retry keep the choice", async () => {
    const s = await chosen();
    await select(s, s.Bbad);
    expect(s.w.head().activation?.failure).toBeDefined();
    expect(leaf(s.w.head(), LOADER)).toEqual({ value: true, source: "base" });
    await s.w.sync.request("retry");
    expect(leaf(s.w.head(), LOADER)).toEqual({ value: true, source: "base" });
  });
});

describe("ordering rows (§6)", () => {
  it("7: B's event arrives while A's run awaits preset.get: B claims and aborts A; A's late answer writes nothing", async () => {
    const s = await scene();
    await start(s, "default");
    const gate = s.w.bb.hold();
    s.w.bb.select(s.A);
    await until(() => s.w.bb.presetCalls.includes("dawn"), "A's fetch");
    s.w.bb.gate = null;
    await select(s, s.B);
    gate.release();
    await steady(s.w);
    const head = s.w.head();
    expect(head.activation).toMatchObject({ identity: s.dusk.identity("dusk") });
    // Only B published: the plain start, then B. No revision from A, no library row for A's clip.
    expect(revisions(s.w)).toBe(2);
    expect(libraryRows(s.w)).toBe(1);
    expect(s.dawn.calls).toEqual(["dawn"]);
  });

  it("8: A→B→A while A1 is slow, B never publishes, A2 commits: only A2's revision; A1 changes no media, catalog or edit", async () => {
    const s = await scene();
    await start(s, s.A);
    s.w.edit({ "background.glass": 0.5 });
    const before = s.w.head();
    const media = libraryRows(s.w);
    // A1: a refresh of A (a new version) that is slow.
    const gate = s.w.bb.hold();
    await s.dawn.update("1.1.0");
    s.w.bb.emit("system:changed");
    await until(() => asked(s, "dawn") === 2, "A1's fetch");
    s.w.bb.gate = null;
    s.dusk.mode = "hang";
    s.w.bb.select(s.B);
    await until(() => asked(s, "dusk") === 1, "B's fetch");
    await select(s, s.A);
    const after = s.w.head();
    expect(after.revision).toBe(before.revision + 1);
    expectShippedDawn(s, after);
    gate.release();
    await steady(s.w);
    const late = s.w.head();
    expect([late.revision, late.seq, late.catalogRev, late.layers]).toEqual([after.revision, after.seq, after.catalogRev, after.layers]);
    expect(libraryRows(s.w)).toBe(media);
  });

  it("9: A→B→A where B published: A's publish is a switch from B: shipped A", async () => {
    const s = await scene();
    await start(s, s.A);
    s.w.edit({ "background.glass": 0.5 });
    await select(s, s.B);
    expect(s.w.head().activation).toMatchObject({ identity: s.dusk.identity("dusk") });
    await select(s, s.A);
    expectShippedDawn(s);
  });

  it("12: a person edits glass during a same-theme refresh: the refresh keeps the edit", async () => {
    const s = await scene();
    await start(s, s.A);
    const gate = s.w.bb.hold();
    presetGlass(s, s.dawn, "dawn", 0.25);
    await s.dawn.update("1.1.0");
    s.w.bb.emit("system:changed");
    await until(() => asked(s, "dawn") === 2, "the refresh's fetch");
    s.w.edit({ "background.glass": 0.5 });
    gate.release();
    s.w.bb.gate = null;
    await steady(s.w);
    const head = s.w.head();
    expect(head.activation?.supplier).toMatchObject({ version: "1.1.0" });
    expect(head.layers.preset).toMatchObject({ "background.glass": 0.25 });
    expect(leaf(head, "background.glass")).toEqual({ value: 0.5, source: "edit" });
  });

  it("13: an edit during a switch is carried; afterwards a save based on the old revision conflicts (activation)", async () => {
    const s = await scene();
    await start(s, s.A);
    const old = s.w.head();
    const gate = s.w.bb.hold();
    s.w.bb.select(s.B);
    await until(() => asked(s, "dusk") === 1, "B's fetch");
    s.w.edit({ "background.fit": "cover" });
    gate.release();
    s.w.bb.gate = null;
    await steady(s.w);
    const head = s.w.head();
    expect(head.activation).toMatchObject({ identity: s.dusk.identity("dusk") });
    expect(leaf(head, "background.fit")).toEqual({ value: "cover", source: "edit" });
    const stale = s.w.store.transact((tx) =>
      tx.write({ expected: { epoch: old.epoch, revision: old.revision }, set: { "background.opacity": 0.3 }, cause: "edit" }),
    ).value;
    expect(stale).toMatchObject({ ok: false, code: "conflict", reason: "activation" });
  });

  it("14: a personal choice during a run is written to the base and kept", async () => {
    const s = await scene();
    await start(s, s.A);
    const gate = s.w.bb.hold();
    s.w.bb.select(s.B);
    await until(() => asked(s, "dusk") === 1, "B's fetch");
    s.w.edit({ [LOADER]: true });
    gate.release();
    s.w.bb.gate = null;
    await steady(s.w);
    const head = s.w.head();
    expect(head.activation).toMatchObject({ identity: s.dusk.identity("dusk") });
    expect(head.layers.base).toMatchObject({ [LOADER]: true });
    expect(head.layers.edits).toEqual({});
  });

  it("15: a supplier update while A is applied: a refresh publishes, keeps the edits and records the new fingerprint", async () => {
    const s = await scene();
    await start(s, s.A);
    s.w.edit({ "background.glass": 0.5 });
    const before = s.w.head();
    await s.dawn.update("1.1.0");
    await supplierChanged(s);
    const head = s.w.head();
    expect(head.revision).toBe(before.revision + 1);
    expect(head.activation?.supplier?.fingerprint).toMatch(/^1\.1\.0\|/);
    expect(head.activation?.digest).not.toBe(before.activation?.digest);
    expect(head.layers.edits).toEqual({ "background.glass": 0.5 });
  });

  it("16: a supplier update during A's run: claim again, abort the old run, run again; the new version commits", async () => {
    const s = await scene();
    await start(s, "default");
    const gate = s.w.bb.hold();
    s.w.bb.select(s.A);
    await until(() => asked(s, "dawn") === 1, "A's fetch");
    s.w.bb.gate = null;
    const generation = s.w.generation();
    await s.dawn.update("1.1.0");
    await supplierChanged(s);
    expect(s.w.generation()).toBe(generation + 1);
    gate.release();
    await steady(s.w);
    const head = s.w.head();
    expect(head.activation?.supplier).toMatchObject({ version: "1.1.0" });
    expect(revisions(s.w)).toBe(2);
  });

  it("18: a crash after the stage commit, before the publish: the old snapshot; the startup run reuses the staged bytes", async () => {
    let crash = true;
    const s = await scene({
      fault: (point) => {
        if (crash && point === "before-commit") throw new Error("crash before the publish");
      },
    });
    await start(s, "default");
    const old = s.w.head();
    await select(s, s.A);
    expect(s.w.head()).toMatchObject({ revision: old.revision, activation: null });
    const staged = s.w.db.prepare("SELECT count(*) FROM background_stage").pluck().get() as number;
    expect(staged).toBe(1);
    expect(libraryRows(s.w)).toBe(0);
    crash = false;
    await s.w.stop();
    s.w.db.close();
    const after = world({ file: s.w.file, bb: s.w.bb, clock: s.w.clock, stage: true });
    expect(s.w.stageLog).toEqual(["fetched"]);
    await after.start();
    await steady(after);
    const head = after.head();
    expect(head.activation).toMatchObject({ identity: s.dawn.identity("dawn") });
    expect(head.activation?.assets?.clip?.outcome).toBe("promoted");
    // Re-tagged by key: answered from the staged bytes, not read again.
    expect(after.stageLog).toEqual(["stage"]);
    expect(libraryRows(after)).toBe(1);
  });

  it("19: a crash inside the publish transaction, after the promotion: rolled back, the old snapshot, no library row", async () => {
    let crash = true;
    const s = await scene({
      wrapAssets: (step) => ({
        async prepare(input) {
          const result = await step.prepare(input);
          if (!result.ok || result.beforeCommit === undefined) return result;
          const promote = result.beforeCommit;
          return {
            ...result,
            beforeCommit: (db) => {
              const outcomes = promote(db);
              if (crash) throw new Error("crash inside the publish");
              return outcomes;
            },
          };
        },
      }),
    });
    await start(s, "default");
    const old = s.w.head();
    s.w.bb.select(s.A);
    await steady(s.w);
    const head = s.w.head();
    expect([head.revision, head.seq, head.activation, head.layers]).toEqual([old.revision, old.seq, null, old.layers]);
    expect(libraryRows(s.w)).toBe(0);
  });

  it("21: reapply while an automatic refresh of the same theme is fetching: one reapply follows, not lost, not doubled", async () => {
    const s = await scene();
    await start(s, s.A);
    s.w.edit({ "background.glass": 0.5 });
    const gate = s.w.bb.hold();
    await s.dawn.update("1.1.0");
    s.w.bb.emit("system:changed");
    await until(() => asked(s, "dawn") === 2, "the refresh's fetch");
    const reply = s.w.sync.request("reapply");
    await settle();
    gate.release();
    s.w.bb.gate = null;
    expect(await reply).toEqual({ kind: "ran", outcome: { kind: "published" } });
    await steady(s.w);
    expect(s.dawn.calls.length).toBe(3);
    const head = s.w.head();
    expect(head.layers.edits).toEqual({});
    expect(head.activation?.supplier).toMatchObject({ version: "1.1.0" });
  });

  it("25: A→plain while A's fetch is in flight: the plain claim supersedes, the fold commits, A's late answer is dropped", async () => {
    const s = await scene();
    await start(s, s.B);
    const gate = s.w.bb.hold();
    s.w.bb.select(s.A);
    await until(() => asked(s, "dawn") === 1, "A's fetch");
    s.w.bb.gate = null;
    await select(s, "default");
    const folded = s.w.head();
    expect(folded.activation).toBeNull();
    expect(folded.claim).toBe("plain:default");
    expect(leaf(folded, "background.glass")).toEqual({ value: 0.7, source: "base" });
    gate.release();
    await steady(s.w);
    const head = s.w.head();
    expect([head.revision, head.seq, head.layers]).toEqual([folded.revision, folded.seq, folded.layers]);
  });

  it("26: plain X → plain Y: the claim names Y; no revision, no switch pending", async () => {
    const s = await scene();
    await start(s, "default");
    const before = s.w.head();
    await select(s, "file:sepia");
    const head = s.w.head();
    expect(head.claim).toBe("plain:file:sepia");
    expect([head.revision, head.switchPending]).toEqual([before.revision, false]);
  });
});
