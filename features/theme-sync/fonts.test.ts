// A theme's fonts end to end: the dawn fixture package with a font family
// beside its clip, staged for real and published by the service. The clip and
// the fonts land in one revision through one beforeCommit (design §8, R2), a
// throw from the fonts' promotion rolls the clip back with it, and a retry
// reads again only the file that failed.
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { assetIdentity } from "../contract/digest";
import { MAX_FONT_FILES } from "../fonts/format";
import { addFontBytes } from "../fonts/library";
import { resolveRoles } from "../fonts/resolve";
import { listFaces } from "../fonts/store";
import { woff2 } from "../fonts/test-helpers";
import { disposeFixtures, loadFixture, type FixtureSupplier } from "./fixture-supplier";
import { cleanupWorlds, settle, world, type World } from "./harness";

const promote = vi.hoisted(() => ({ fail: false }));
vi.mock("../fonts/promote", async (importOriginal) => {
  const original = await importOriginal<typeof import("../fonts/promote")>();
  return {
    ...original,
    promoteFonts: (...args: Parameters<typeof original.promoteFonts>) => {
      if (promote.fail) throw new Error("the fonts' promotion failed");
      return original.promoteFonts(...args);
    },
  };
});

afterEach(async () => {
  promote.fail = false;
  cleanupWorlds();
  await disposeFixtures();
});

const WAIT_MS = 10_000;

/** Waits until the service is between observations, twice in a row. */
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

const SANS = woff2(1500, 11);
const ITALIC = woff2(1400, 12);

/** Dawn with a font family (a variable upright and an italic not yet in the package) and a system family. */
async function dawnWithFonts(before: (w: World) => void = () => {}): Promise<{ w: World; dawn: FixtureSupplier }> {
  const w = world({ stage: true });
  before(w);
  const dawn = await loadFixture(w, "dawn");
  mkdirSync(join(dawn.dir, "fonts"), { recursive: true });
  writeFileSync(join(dawn.dir, "fonts", "dawn-sans.woff2"), SANS);
  dawn.writePreset("dawn", {
    ...dawn.preset("dawn"),
    fonts: [
      {
        family: "Dawn Sans",
        files: [
          { file: "./fonts/dawn-sans.woff2", weight: "100 900", style: "normal" },
          { file: "./fonts/dawn-sans-italic.woff2", weight: 400, style: "italic" },
        ],
      },
      { family: "Georgia", system: true },
    ],
  });
  await dawn.reload();
  w.bb.select(dawn.palette("dawn"), { silent: true });
  await w.start();
  await steady(w);
  return { w, dawn };
}

const mediaRows = (w: World) => w.db.prepare("SELECT count(*) FROM background_media").pluck().get() as number;

describe("a theme's fonts", () => {
  it("publish with its clip in one revision: the declaration with each file's content or failure, and a face per staged file", async () => {
    const { w, dawn } = await dawnWithFonts();
    const head = w.head();
    expect(head.activation?.identity).toBe(dawn.identity("dawn"));
    expect(head.activation?.assets).toMatchObject({
      clip: { outcome: "promoted" },
      "fonts/0/0": { outcome: "promoted", identity: assetIdentity(SANS) },
      "fonts/0/1": { outcome: "not_found", source: { file: "./fonts/dawn-sans-italic.woff2" } },
    });
    expect(head.layers.preset?.["fonts.library"]).toEqual([
      {
        family: "Dawn Sans",
        files: [
          { weight: "100 900", style: "normal", content: assetIdentity(SANS) },
          { weight: "400", style: "italic", content: { failed: "not_found", source: { file: "./fonts/dawn-sans-italic.woff2" } } },
        ],
      },
      { family: "Georgia", system: true },
    ]);
    expect(listFaces(w.db).map((face) => [face.family, face.weight, face.style, face.origin])).toEqual([
      ["Dawn Sans", "100 900", "normal", dawn.identity("dawn")],
    ]);
    expect(mediaRows(w)).toBe(1);
  });

  it("roll back with the clip when the fonts' promotion throws: no activation, no clip entry and no face", async () => {
    promote.fail = true;
    const w = world({ stage: true });
    const dawn = await loadFixture(w, "dawn");
    mkdirSync(join(dawn.dir, "fonts"), { recursive: true });
    writeFileSync(join(dawn.dir, "fonts", "dawn-sans.woff2"), SANS);
    dawn.writePreset("dawn", {
      ...dawn.preset("dawn"),
      fonts: [{ family: "Dawn Sans", files: [{ file: "./fonts/dawn-sans.woff2", weight: 400, style: "normal" }] }],
    });
    await dawn.reload();
    const before = w.head();
    w.bb.select(dawn.palette("dawn"), { silent: true });
    await w.start();
    await steady(w);
    const head = w.head();
    expect([head.revision, head.activation, head.layers.preset]).toEqual([before.revision, before.activation, before.layers.preset]);
    expect([mediaRows(w), listFaces(w.db)]).toEqual([0, []]);
  });

  it("retry reads again the file that failed, and adds its face", async () => {
    const { w } = await dawnWithFonts();
    const { dawn } = { dawn: { dir: join(w.file, "..", "theme-fixture-dawn") } };
    writeFileSync(join(dawn.dir, "fonts", "dawn-sans-italic.woff2"), ITALIC);
    const log = w.stageLog.length;
    const reply = await w.sync.request("retry");
    expect(reply).toMatchObject({ kind: "ran", outcome: { kind: "published" } });
    await steady(w);
    expect(w.head().activation?.assets).toMatchObject({
      "fonts/0/0": { outcome: "reused" },
      "fonts/0/1": { outcome: "promoted", identity: assetIdentity(ITALIC) },
    });
    // The upright is answered from the library; only the italic is read.
    expect(w.stageLog.slice(log).filter((entry) => entry.startsWith("font:")).sort()).toEqual(["font:fetched", "font:library"]);
    expect(listFaces(w.db).map((face) => face.style).sort()).toEqual(["italic", "normal"]);
  });

  const MONO = woff2(1300, 13);
  /** Dawn with two families whose italic and mono files are missing, applied: fonts/0/1 and fonts/1/0 failed. */
  async function dawnMissingTwo(): Promise<{ w: World; dawn: FixtureSupplier }> {
    const w = world({ stage: true });
    const dawn = await loadFixture(w, "dawn");
    mkdirSync(join(dawn.dir, "fonts"), { recursive: true });
    writeFileSync(join(dawn.dir, "fonts", "dawn-sans.woff2"), SANS);
    const preset = dawn.preset("dawn") as { settings?: Record<string, Record<string, unknown>> };
    dawn.writePreset("dawn", {
      ...preset,
      settings: { ...preset.settings, fonts: { ...preset.settings?.fonts, mono: "Dawn Mono" } },
      fonts: [
        {
          family: "Dawn Sans",
          files: [
            { file: "./fonts/dawn-sans.woff2", weight: "100 900", style: "normal" },
            { file: "./fonts/dawn-sans-italic.woff2", weight: 400, style: "italic" },
          ],
        },
        { family: "Dawn Mono", files: [{ file: "./fonts/dawn-mono.woff2", weight: 400, style: "normal" }] },
      ],
    });
    await dawn.reload();
    w.bb.select(dawn.palette("dawn"), { silent: true });
    await w.start();
    await steady(w);
    expect(w.head().activation?.assets).toMatchObject({ "fonts/0/1": { outcome: "not_found" }, "fonts/1/0": { outcome: "not_found" } });
    return { w, dawn };
  }

  it("retry PATH reads again only the failed files that asset or setting names: one file, then a role's family; an asset in use has nothing to retry", async () => {
    const { w, dawn } = await dawnMissingTwo();
    writeFileSync(join(dawn.dir, "fonts", "dawn-sans-italic.woff2"), ITALIC);
    writeFileSync(join(dawn.dir, "fonts", "dawn-mono.woff2"), MONO);

    // One file: the mono file stays failed although it could now be read.
    expect(await w.sync.request("retry", 10_000, { path: "fonts/0/1" })).toMatchObject({ kind: "ran", outcome: { kind: "published" } });
    await steady(w);
    expect(w.head().activation?.assets).toMatchObject({ "fonts/0/1": { outcome: "promoted", identity: assetIdentity(ITALIC) }, "fonts/1/0": { outcome: "not_found" } });

    // A role: the files of the family it resolves to.
    expect(await w.sync.request("retry", 10_000, { path: "fonts.mono" })).toMatchObject({ kind: "ran", outcome: { kind: "published" } });
    await steady(w);
    expect(w.head().activation?.assets).toMatchObject({ "fonts/1/0": { outcome: "promoted", identity: assetIdentity(MONO) } });

    // The clip is in use; a setting no asset feeds is refused.
    expect(await w.sync.request("retry", 10_000, { path: "background.media" })).toEqual({ kind: "nothing" });
    expect(await w.sync.request("retry", 10_000, { path: "chat.loader" })).toMatchObject({ kind: "refused", message: expect.stringContaining("clip, fonts/0/0, fonts/0/1, fonts/1/0") });
  });

  it("a scoped retry and a plain retry that merge into one run read every failed file again, not only the scoped one", async () => {
    const { w, dawn } = await dawnMissingTwo();
    // A run in flight, held at its preset read, so the two retries arrive during it and merge into the run after it.
    const first = w.bb.hold();
    const calls = w.bb.counts.preset;
    const reapply = w.sync.request("reapply", 10_000);
    await vi.waitFor(() => expect(w.bb.counts.preset).toBe(calls + 1));
    const scoped = w.sync.request("retry", 10_000, { path: "fonts/0/1" });
    const plain = w.sync.request("retry", 10_000);
    // The run after it is held too; the files become readable only then, so the held run cannot have read them.
    const second = w.bb.hold();
    first.release();
    await vi.waitFor(() => expect(w.bb.counts.preset).toBe(calls + 2));
    expect(w.head().activation?.assets).toMatchObject({ "fonts/0/1": { outcome: "not_found" }, "fonts/1/0": { outcome: "not_found" } });
    writeFileSync(join(dawn.dir, "fonts", "dawn-sans-italic.woff2"), ITALIC);
    writeFileSync(join(dawn.dir, "fonts", "dawn-mono.woff2"), MONO);
    second.release();
    w.bb.gate = null;
    await Promise.all([reapply, scoped, plain]);
    await steady(w);
    expect(w.bb.counts.preset).toBe(calls + 2);
    expect(w.head().activation?.assets).toMatchObject({
      "fonts/0/1": { outcome: "promoted", identity: assetIdentity(ITALIC) },
      "fonts/1/0": { outcome: "promoted", identity: assetIdentity(MONO) },
    });
  });

  it("resolve a role naming the theme's family to its declared file before the person's own, in the published revision", async () => {
    const mine = woff2(1600, 21);
    const { w } = await dawnWithFonts((w) => {
      addFontBytes(w.db, { family: "dawn sans", weight: "100 900", style: "normal", bytes: mine, source: "url", sourceUrl: null });
    });
    const head = w.head();
    const roles = resolveRoles(w.db, {
      roles: { sans: "Dawn Sans", mono: "Georgia", terminal: null },
      declared: head.values["fonts.library"] as never,
      pluginId: "genui-next",
    });
    expect(roles.sans).toMatchObject({ kind: "library", faces: [{ content: assetIdentity(SANS), weight: "100 900" }] });
    expect(roles.mono).toEqual({ kind: "system", family: "Georgia", declared: true });
    expect(roles.terminal).toEqual({ kind: "bb" });
  });

  it("record a file past the library's limits as full, keep the declaration, and add no face", async () => {
    const { w } = await dawnWithFonts((w) => {
      for (let seed = 0; seed < MAX_FONT_FILES; seed += 1) {
        addFontBytes(w.db, { family: `Mine ${seed}`, weight: 400, style: "normal", bytes: woff2(900, 100 + seed), source: "url", sourceUrl: null });
      }
    });
    const head = w.head();
    expect(head.activation?.assets?.["fonts/0/0"]).toMatchObject({ outcome: "full" });
    expect((head.layers.preset?.["fonts.library"] as Array<{ files?: Array<{ content: unknown }> }>)[0]!.files![0]!.content).toBe(assetIdentity(SANS));
    expect(listFaces(w.db).filter((face) => face.family === "Dawn Sans")).toEqual([]);
  });

  it("reuse the theme's faces when it comes back after another theme", async () => {
    const { w, dawn } = await dawnWithFonts();
    const dusk = await loadFixture(w, "dusk");
    w.bb.select(dusk.palette("dusk"));
    await steady(w);
    expect(w.head().activation?.identity).toBe(dusk.identity("dusk"));
    expect(w.head().values["fonts.library"]).toBeNull();
    const log = w.stageLog.length;
    w.bb.select(dawn.palette("dawn"));
    await steady(w);
    const head = w.head();
    expect(head.activation?.identity).toBe(dawn.identity("dawn"));
    expect(head.activation?.assets?.["fonts/0/0"]).toMatchObject({ outcome: "reused" });
    // Staged three at a time, so the log is in the order they finished.
    expect(w.stageLog.slice(log).filter((entry) => entry.startsWith("font:")).sort()).toEqual(["font:library", "font:not_found"]);
    expect(listFaces(w.db).filter((face) => face.family === "Dawn Sans")).toHaveLength(1);
  });
});
