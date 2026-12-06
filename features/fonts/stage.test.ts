// Staging a theme's font file: the same containment table as the clip's
// (features/background/stage.test.ts), the URL guards through the shared
// downloader, signature and structure checks, dedupe against the library,
// the memo, the claim and the font quota. Real SQLite with the shipped
// migrations and real temp directories; the network is stubbed.
import { execFileSync } from "node:child_process";
import {
  appendFileSync,
  closeSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  renameSync,
  rmSync,
  symlinkSync,
  truncateSync,
  utimesSync,
  writeFileSync,
  writeSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import { afterEach, describe, expect, it } from "vitest";
import { appearancePaths } from "../appearance/paths";
import { createAppearanceStore } from "../appearance/store";
import { backgroundCopy } from "../background/legacy-copy";
import { fetchStub, html, lookupStub, ok, redirect, type RouteHandler } from "../background/test-helpers";
import { assetIdentity } from "../contract/digest";
import { countHandleReads } from "../shared/handle-reads.fixture";
import { MIGRATIONS } from "../migrations";
import { expectFontInvariant } from "./fonts-invariant.fixture";
import { MAX_FONT_FILE_BYTES } from "./format";
import { addFontBytes, removeFont } from "./library";
import { FONT_STAGE_QUOTA, createFontStager, type FontStageOutcome, type FontStagerDeps, type FontSource } from "./stage";
import { otf, ttf, woff, woff2 } from "./test-helpers";

const opened: Database.Database[] = [];
const dirs: string[] = [];
afterEach(() => {
  opened.splice(0).forEach((db) => db.close());
  dirs.splice(0).forEach((dir) => rmSync(dir, { recursive: true, force: true }));
});

const URL_A = "https://fonts.example.com/a.woff2";

function setup(options: { routes?: Record<string, RouteHandler>; lookup?: Record<string, string[]>; deps?: Partial<FontStagerDeps> } = {}) {
  const db = new Database(":memory:");
  opened.push(db);
  for (const statement of MIGRATIONS) db.exec(statement);
  const store = createAppearanceStore(db, { paths: appearancePaths, copy: backgroundCopy });
  store.start();
  const fetch = fetchStub(options.routes ?? {});
  const base = mkdtempSync(join(tmpdir(), "font-stage-"));
  dirs.push(base);
  const root = join(base, "theme");
  const outside = join(base, "outside");
  mkdirSync(join(root, "assets"), { recursive: true });
  mkdirSync(outside);
  const stager = createFontStager({ db, store, download: { fetch, lookup: lookupStub(options.lookup), timeoutMs: 2000 }, ...options.deps });
  const supplier = { pluginId: "acme-theme", version: "1.0.0", rootDir: root };
  const stage = (generation: number, source: FontSource, extra: { refetch?: boolean; supplier?: typeof supplier } = {}) =>
    stager.stageFont({
      generation,
      supplier: extra.supplier ?? supplier,
      source,
      ...(extra.refetch === undefined ? {} : { refetch: extra.refetch }),
      signal: new AbortController().signal,
    });
  return { db, store, fetch, base, root, outside, supplier, stage };
}

const file = (path: string): FontSource => ({ file: path });
const url = (href: string): FontSource => ({ url: href });
const failed = (outcome: FontStageOutcome) => (outcome.ok ? "ok" : outcome.code);
const stageRows = (db: Database.Database) =>
  db.prepare("SELECT source_key, content_hash, format, size, held, generation FROM fonts_stage ORDER BY staged_at, rowid").all() as Array<{
    source_key: string;
    content_hash: string;
    format: string;
    size: number;
    held: number;
    generation: number;
  }>;
const count = (db: Database.Database, table: string) => db.prepare(`SELECT count(*) FROM ${table}`).pluck().get() as number;

describe("stageFont: a packaged file", () => {
  it("stages the file under the claim, holds it, and adds no face", async () => {
    const t = setup();
    const bytes = woff2(900);
    writeFileSync(join(t.root, "assets/a.woff2"), bytes);
    const before = t.store.read();
    const { generation } = t.store.claim("acme:theme");
    expect(await t.stage(generation, file("./assets/a.woff2"))).toEqual({
      ok: true,
      content: assetIdentity(bytes),
      source: { file: "./assets/a.woff2" },
      format: "woff2",
      size: 900,
      via: "fetched",
    });
    expect(stageRows(t.db)).toEqual([expect.objectContaining({ content_hash: assetIdentity(bytes), format: "woff2", held: 1, generation })]);
    expect(count(t.db, "fonts_face")).toBe(0);
    const after = t.store.read();
    expect({ revision: after.revision, seq: after.seq }).toEqual({ revision: before.revision, seq: before.seq });
    expectFontInvariant(t.db);
  });

  it.each([
    ["woff", woff(500)],
    ["ttf", ttf(500)],
    ["otf", otf(500)],
  ])("stages a %s file", async (format, bytes) => {
    const t = setup();
    writeFileSync(join(t.root, "assets/a.font"), bytes);
    expect(await t.stage(t.store.claim("acme:theme").generation, file("./assets/a.font"))).toMatchObject({ ok: true, format });
  });

  it.each([
    ["a symlink inside the package that points inside it", "ok"],
    ["a symlinked root directory", "ok"],
    ["a symlink pointing outside the package", "escape"],
    ["a parent directory symlinked outside the package", "escape"],
    ["a directory", "not_a_file"],
    ["a FIFO", "not_a_file"],
    ["a missing file", "not_found"],
    ["a file over 8 MiB", "too_large"],
    ["bytes that are not a font", "unsupported_type"],
    ["a font whose structure is broken", "unsupported_type"],
  ])("%s: %s", async (label, expected) => {
    const t = setup();
    writeFileSync(join(t.root, "assets/real.woff2"), woff2(600));
    let source = file("./assets/font.woff2");
    let supplier = t.supplier;
    switch (label) {
      case "a symlink inside the package that points inside it":
        symlinkSync(join(t.root, "assets/real.woff2"), join(t.root, "assets/font.woff2"));
        break;
      case "a symlinked root directory":
        symlinkSync(t.root, join(t.base, "linked-theme"));
        supplier = { ...t.supplier, rootDir: join(t.base, "linked-theme") };
        source = file("./assets/real.woff2");
        break;
      case "a symlink pointing outside the package":
        writeFileSync(join(t.outside, "secret.woff2"), woff2(600, 1));
        symlinkSync(join(t.outside, "secret.woff2"), join(t.root, "assets/font.woff2"));
        break;
      case "a parent directory symlinked outside the package":
        writeFileSync(join(t.outside, "font.woff2"), woff2(600, 1));
        symlinkSync(t.outside, join(t.root, "linked"));
        source = file("./linked/font.woff2");
        break;
      case "a directory":
        mkdirSync(join(t.root, "assets/font.woff2"));
        break;
      case "a FIFO":
        execFileSync("mkfifo", [join(t.root, "assets/font.woff2")]);
        break;
      case "a missing file":
        break;
      case "a file over 8 MiB":
        writeFileSync(join(t.root, "assets/font.woff2"), woff2(64));
        truncateSync(join(t.root, "assets/font.woff2"), MAX_FONT_FILE_BYTES + 1);
        break;
      case "bytes that are not a font":
        writeFileSync(join(t.root, "assets/font.woff2"), html());
        break;
      case "a font whose structure is broken":
        writeFileSync(join(t.root, "assets/font.woff2"), woff2(600, 0, 0));
        break;
    }
    const outcome = await t.stage(t.store.claim("acme:theme").generation, source, { supplier });
    expect(failed(outcome)).toBe(expected);
    if (!outcome.ok) {
      expect(outcome).toMatchObject({ source });
      expect(stageRows(t.db), "a failure stores nothing").toEqual([]);
      expect(count(t.db, "fonts_file")).toBe(0);
    }
  });

  it("refuses an intermediate directory swapped outside between the path check and the open (descriptor check)", async () => {
    const t = setup({
      deps: {
        beforeOpen: () => {
          renameSync(join(t.root, "assets"), join(t.root, "moved"));
          symlinkSync(t.outside, join(t.root, "assets"));
        },
      },
    });
    writeFileSync(join(t.root, "assets/font.woff2"), woff2(600));
    writeFileSync(join(t.outside, "font.woff2"), woff2(600, 1));
    expect(failed(await t.stage(t.store.claim("acme:theme").generation, file("./assets/font.woff2")))).toBe("escape");
  });

  it("refuses the same swap where the descriptor's path cannot be read, by checking the path again", async () => {
    const t = setup({
      deps: {
        openedPath: () => null,
        beforeOpen: () => {
          renameSync(join(t.root, "assets"), join(t.root, "moved"));
          symlinkSync(t.outside, join(t.root, "assets"));
        },
      },
    });
    writeFileSync(join(t.root, "assets/font.woff2"), woff2(600));
    writeFileSync(join(t.outside, "font.woff2"), woff2(600, 1));
    expect(failed(await t.stage(t.store.claim("acme:theme").generation, file("./assets/font.woff2")))).toBe("escape");
  });

  it("refuses a final component swapped to a symlink after the path check", async () => {
    const t = setup({
      deps: {
        beforeOpen: (real) => {
          rmSync(real);
          writeFileSync(join(t.outside, "font.woff2"), woff2(600, 1));
          symlinkSync(join(t.outside, "font.woff2"), real);
        },
      },
    });
    writeFileSync(join(t.root, "assets/font.woff2"), woff2(600));
    expect(failed(await t.stage(t.store.claim("acme:theme").generation, file("./assets/font.woff2")))).toBe("escape");
  });

  it("refuses the same swap made at the open and undone before the fallback check, by the descriptor's device and inode", async () => {
    let undo = () => {};
    const t = setup({
      deps: {
        beforeOpen: () => {
          renameSync(join(t.root, "assets"), join(t.root, "moved"));
          symlinkSync(t.outside, join(t.root, "assets"));
          undo = () => {
            rmSync(join(t.root, "assets"));
            renameSync(join(t.root, "moved"), join(t.root, "assets"));
          };
        },
        openedPath: () => {
          undo();
          return null;
        },
      },
    });
    writeFileSync(join(t.root, "assets/font.woff2"), woff2(600));
    writeFileSync(join(t.outside, "font.woff2"), woff2(600, 1));
    const outcome = await t.stage(t.store.claim("acme:theme").generation, file("./assets/font.woff2"));
    expect(outcome.ok && outcome.content === assetIdentity(woff2(600, 1)), "the outside file's bytes were staged").toBe(false);
    expect(outcome).toMatchObject({ ok: false, code: "escape", message: expect.stringMatching(/moved outside/) });
  });

  it("opens with O_NOFOLLOW: a final component swapped to a symlink is refused even when the descriptor check passes", async () => {
    let real = "";
    const t = setup({
      deps: {
        beforeOpen: (path) => {
          real = path;
          rmSync(path);
          writeFileSync(join(t.outside, "font.woff2"), woff2(600, 1));
          symlinkSync(join(t.outside, "font.woff2"), path);
        },
        openedPath: () => real,
      },
    });
    writeFileSync(join(t.root, "assets/font.woff2"), woff2(600));
    const outcome = await t.stage(t.store.claim("acme:theme").generation, file("./assets/font.woff2"));
    expect(outcome).toMatchObject({ ok: false, code: "escape", message: expect.stringMatching(/changed to a symlink/) });
  });

  it.each([
    ["grew", "too_large"],
    ["shrank", "unavailable"],
    ["was rewritten in place at the same size", "unavailable"],
  ])("refuses a file that %s between the size check and the read: %s", async (change, expected) => {
    const t = setup({
      deps: {
        beforeRead: () => {
          const path = join(t.root, "assets/font.woff2");
          if (change === "grew") appendFileSync(path, Buffer.alloc(500, 1));
          else if (change === "shrank") truncateSync(path, 200);
          else {
            const fd = openSync(path, "r+");
            writeSync(fd, woff2(600, 5), 0, 600, 0);
            closeSync(fd);
            utimesSync(path, new Date(), new Date(Date.now() + 60_000));
          }
        },
      },
    });
    writeFileSync(join(t.root, "assets/font.woff2"), woff2(600));
    expect(failed(await t.stage(t.store.claim("acme:theme").generation, file("./assets/font.woff2")))).toBe(expected);
    expect(stageRows(t.db)).toEqual([]);
  });

  it("answers a second stage of an unchanged file from the memo, reading no bytes", async () => {
    const t = setup();
    writeFileSync(join(t.root, "assets/a.woff2"), woff2(600));
    const reads = await countHandleReads(t.root);
    try {
      expect(await t.stage(t.store.claim("acme:theme").generation, file("./assets/a.woff2"))).toMatchObject({ ok: true, via: "fetched" });
      const afterFirst = reads.count;
      expect(afterFirst).toBeGreaterThan(0);
      const g2 = t.store.claim("acme:theme").generation;
      const second = await t.stage(g2, file("./assets/a.woff2"));
      expect(second).toMatchObject({ ok: true, via: "stage" });
      expect(reads.count - afterFirst, "the memo answered before any read").toBe(0);
      // Re-tagged to the newer claim, so the quota keeps it.
      expect(stageRows(t.db)).toEqual([expect.objectContaining({ held: 1, generation: g2 })]);
    } finally {
      reads.restore();
    }
  });
});

describe("stageFont: a URL", () => {
  it("downloads once per supplier version, and again on refetch or a new version", async () => {
    const t = setup({ routes: { [URL_A]: () => ok(woff2(700)) } });
    expect(await t.stage(t.store.claim("acme:theme").generation, url(URL_A))).toMatchObject({ ok: true, via: "fetched", format: "woff2" });
    expect(await t.stage(t.store.claim("acme:theme").generation, url(URL_A))).toMatchObject({ ok: true, via: "stage" });
    expect(t.fetch).toHaveBeenCalledTimes(1);
    await t.stage(t.store.claim("acme:theme").generation, url(URL_A), { refetch: true });
    expect(t.fetch).toHaveBeenCalledTimes(2);
    await t.stage(t.store.claim("acme:theme").generation, url(URL_A), { supplier: { ...t.supplier, version: "1.0.1" } });
    expect(t.fetch).toHaveBeenCalledTimes(3);
    const init = (t.fetch.mock.calls[0] as [URL, RequestInit])[1];
    expect(new Headers(init.headers).get("accept")).toMatch(/^font\/woff2/);
  });

  it.each([
    ["a redirect to a private address", "blocked"],
    ["a declared size over 8 MiB", "too_large"],
    ["bytes that are not a font", "unsupported_type"],
    ["a font whose length field is wrong", "unsupported_type"],
    ["a URL with credentials", "invalid_url"],
    ["a server error", "unavailable"],
  ])("%s: %s", async (label, expected) => {
    let href = URL_A;
    const routes: Record<string, RouteHandler> = {};
    switch (label) {
      case "a redirect to a private address":
        routes[URL_A] = () => redirect("http://internal.test/a.woff2");
        break;
      case "a declared size over 8 MiB":
        routes[URL_A] = () => new Response(new Uint8Array(woff2(64)), { headers: { "content-length": String(MAX_FONT_FILE_BYTES + 1) } });
        break;
      case "bytes that are not a font":
        routes[URL_A] = () => ok(html(), "font/woff2");
        break;
      case "a font whose length field is wrong": {
        const bytes = woff2(600);
        bytes.writeUInt32BE(601, 8);
        routes[URL_A] = () => ok(bytes);
        break;
      }
      case "a URL with credentials":
        href = "https://user:secret@fonts.example.com/a.woff2";
        break;
      case "a server error":
        routes[URL_A] = () => new Response("down", { status: 503 });
        break;
    }
    const t = setup({ routes, lookup: { "internal.test": ["10.0.0.7"] } });
    const outcome = await t.stage(t.store.claim("acme:theme").generation, url(href));
    expect(failed(outcome)).toBe(expected);
    expect(outcome).toMatchObject({ source: { url: href } });
    expect(stageRows(t.db)).toEqual([]);
  });
});

describe("stageFont: dedupe, the claim and the quota", () => {
  it("records only a memo when the file is already in the library, even with the library full", async () => {
    const t = setup();
    const bytes = woff2(800);
    addFontBytes(t.db, { family: "Inter", weight: 400, style: "normal", bytes, source: "url", sourceUrl: null });
    writeFileSync(join(t.root, "assets/a.woff2"), bytes);
    expect(await t.stage(t.store.claim("acme:theme").generation, file("./assets/a.woff2"))).toMatchObject({ ok: true, via: "library" });
    expect(stageRows(t.db)).toEqual([expect.objectContaining({ held: 0 })]);
  });

  it("re-reads when the library face the memo relied on is removed before the stage commit", async () => {
    const t = setup();
    const bytes = woff2(800);
    const added = addFontBytes(t.db, { family: "Inter", weight: 400, style: "normal", bytes, source: "url", sourceUrl: null });
    writeFileSync(join(t.root, "assets/a.woff2"), bytes);
    expect(await t.stage(t.store.claim("acme:theme").generation, file("./assets/a.woff2"))).toMatchObject({ via: "library" });
    // The memo answers next time, but the face goes first: the run reads the bytes and holds them.
    removeFont(t.db, added.face.id);
    expect(await t.stage(t.store.claim("acme:theme").generation, file("./assets/a.woff2"))).toMatchObject({ ok: true, via: "fetched" });
    expect(stageRows(t.db)).toEqual([expect.objectContaining({ held: 1 })]);
    expectFontInvariant(t.db);
  });

  it("answers superseded before any I/O when the claim has moved, and stores nothing for a claim superseded in flight", async () => {
    const t = setup({ routes: { [URL_A]: () => ok(woff2(700)) } });
    const { generation } = t.store.claim("acme:theme");
    t.store.claim("acme:other");
    expect(await t.stage(generation, url(URL_A))).toEqual({ ok: false, code: "superseded" });
    expect(t.fetch).not.toHaveBeenCalled();

    const slow = setup({
      routes: {
        [URL_A]: () => {
          slow.store.claim("acme:newer");
          return ok(woff2(700));
        },
      },
    });
    expect(await slow.stage(slow.store.claim("acme:theme").generation, url(URL_A))).toEqual({ ok: false, code: "superseded" });
    expect(stageRows(slow.db)).toEqual([]);
    expect(count(slow.db, "fonts_file")).toBe(0);
  });

  it("drops older claims' holds first, and answers stage_full without changing anything when that is not enough", async () => {
    const t = setup({ deps: { quota: { bytes: 1500, memoRows: 256 } } });
    writeFileSync(join(t.root, "assets/a.woff2"), woff2(700, 1));
    writeFileSync(join(t.root, "assets/b.woff2"), woff2(700, 2));
    writeFileSync(join(t.root, "assets/c.woff2"), woff2(700, 3));
    const g1 = t.store.claim("acme:theme").generation;
    await t.stage(g1, file("./assets/a.woff2"));
    const g2 = t.store.claim("acme:theme").generation;
    await t.stage(g2, file("./assets/b.woff2"));
    // a (older claim) is dropped to make room for c.
    expect(await t.stage(g2, file("./assets/c.woff2"))).toMatchObject({ ok: true, via: "fetched" });
    expect(stageRows(t.db).map((row) => row.held)).toEqual([0, 1, 1]);
    // Nothing older left: a fourth file does not fit.
    writeFileSync(join(t.root, "assets/d.woff2"), woff2(700, 4));
    const before = stageRows(t.db);
    expect(failed(await t.stage(g2, file("./assets/d.woff2")))).toBe("stage_full");
    expect(stageRows(t.db)).toEqual(before);
    expectFontInvariant(t.db);
  });

  it("trims memo rows after a fetched stage whose drops turn older holds into memos", async () => {
    const t = setup({ deps: { quota: { bytes: 800, memoRows: 1 } } });
    for (const [name, seed] of [["a", 1], ["b", 2], ["c", 3]] as const) writeFileSync(join(t.root, `assets/${name}.woff2`), woff2(700, seed));
    await t.stage(t.store.claim("acme:theme").generation, file("./assets/a.woff2"));
    // b drops a's hold: one memo, within memoRows.
    await t.stage(t.store.claim("acme:theme").generation, file("./assets/b.woff2"));
    expect(stageRows(t.db).map((row) => [row.content_hash, row.held])).toEqual([
      [assetIdentity(woff2(700, 1)), 0],
      [assetIdentity(woff2(700, 2)), 1],
    ]);
    // c drops b's hold: two memos, so the oldest (a) goes.
    expect(await t.stage(t.store.claim("acme:theme").generation, file("./assets/c.woff2"))).toMatchObject({ ok: true, via: "fetched" });
    expect(stageRows(t.db).map((row) => [row.content_hash, row.held])).toEqual([
      [assetIdentity(woff2(700, 2)), 0],
      [assetIdentity(woff2(700, 3)), 1],
    ]);
    expectFontInvariant(t.db);
  });

  it("has its own quota", () => {
    expect(FONT_STAGE_QUOTA).toEqual({ bytes: 64 * 1024 * 1024, memoRows: 256 });
  });
});
