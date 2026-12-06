// Staging a theme's clip: canonical containment, the URL, magic-byte and size
// guards, dedupe before capacity, the backfill gate, the stale-memo re-read,
// the per-kind quota, and the claim check. Real SQLite with the shipped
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
import { createAppearanceStore, type AppearanceStore } from "../appearance/store";
import { assetIdentity, failureIdentity } from "../contract/digest";
import { MIGRATIONS } from "../migrations";
import { expectContentInvariant } from "./content-invariant.fixture";
import { withContent } from "./content-store";
import { startMediaHasher, type MediaHasher } from "./hasher";
import { backgroundCopy } from "./legacy-copy";
import { MAX_LIBRARY_ENTRIES, MAX_MEDIA_BYTES } from "./model";
import type { PresetClip } from "./preset";
import { countHandleReads } from "../shared/handle-reads.fixture";
import { createStager, presetEntry, STAGE_QUOTA, type StageOutcome, type StagerDeps } from "./stage";
import { fetchStub, html, lookupStub, mp4, ok, png, redirect, webm, type RouteHandler } from "./test-helpers";

const opened: Database.Database[] = [];
const dirs: string[] = [];
const controllers: AbortController[] = [];
afterEach(() => {
  controllers.splice(0).forEach((controller) => controller.abort());
  opened.splice(0).forEach((db) => db.close());
  dirs.splice(0).forEach((dir) => rmSync(dir, { recursive: true, force: true }));
});

const URL_A = "https://cdn.example.com/a.mp4";

function setup(
  options: {
    routes?: Record<string, RouteHandler>;
    lookup?: Record<string, string[]>;
    deps?: Partial<StagerDeps>;
  } = {},
) {
  const db = new Database(":memory:");
  opened.push(db);
  for (const statement of MIGRATIONS) db.exec(statement);
  const store = createAppearanceStore(db, { paths: appearancePaths, copy: backgroundCopy });
  store.start();
  const controller = new AbortController();
  controllers.push(controller);
  const hasher = startMediaHasher({
    db,
    signal: controller.signal,
    log: () => {},
    commit: (input) => {
      db.transaction(() =>
        withContent(db, (c) => (input.bytes === null ? c.recordHash(input.id, input.hash) : c.convert(input.id, input.hash, input.bytes))),
      )();
    },
  });
  const fetch = fetchStub(options.routes ?? {});
  const base = mkdtempSync(join(tmpdir(), "stage-"));
  dirs.push(base);
  const root = join(base, "theme");
  const outside = join(base, "outside");
  mkdirSync(join(root, "assets"), { recursive: true });
  mkdirSync(outside);
  const stager = createStager({
    db,
    store,
    hasher,
    download: { fetch, lookup: lookupStub(options.lookup), timeoutMs: 2000 },
    ...options.deps,
  });
  const supplier = { pluginId: "acme-theme", version: "1.0.0", rootDir: root };
  const stage = (generation: number, clip: PresetClip, extra: { refetch?: boolean; supplier?: typeof supplier } = {}) =>
    stager.stageClip({
      generation,
      supplier: extra.supplier ?? supplier,
      clip,
      ...(extra.refetch === undefined ? {} : { refetch: extra.refetch }),
      signal: new AbortController().signal,
    });
  return { db, store, hasher, fetch, base, root, outside, supplier, stage, controller };
}

const file = (path: string): PresetClip => ({ name: "Clip", file: path });
const url = (href: string): PresetClip => ({ name: "Clip", url: href });

const count = (db: Database.Database, table: string) =>
  db.prepare(`SELECT count(*) FROM ${table}`).pluck().get() as number;
const stageRows = (db: Database.Database) =>
  db
    // has_bytes: the row holds its content's pieces in the content store.
    .prepare("SELECT source_key, asset, content_hash, size, coalesce(held, 0) AS has_bytes, generation FROM background_stage ORDER BY staged_at, rowid")
    .all() as Array<{ source_key: string; asset: string; content_hash: string; size: number; has_bytes: number; generation: number }>;

let libraryRows = 0;
function insertLibrary(db: Database.Database, bytes: Buffer, hash: string | null = assetIdentity(bytes)): string {
  libraryRows += 1;
  const id = libraryRows.toString(16).padStart(24, "0");
  db.prepare(
    `INSERT INTO background_media (id, name, kind, mime, size, bytes, source, source_url, created_at, content_hash)
     VALUES (?, 'mine', 'video', 'video/mp4', ?, ?, 'upload', NULL, ?, ?)`,
  ).run(id, bytes.length, bytes, libraryRows, hash);
  return id;
}

const failed = (outcome: StageOutcome) => (outcome.ok ? "ok" : outcome.code);
const pieces = (db: Database.Database, hash: string) =>
  db.prepare("SELECT count(*) FROM background_chunk WHERE content_hash = ?").pluck().get(hash) as number;

describe("stageClip: a packaged file", () => {
  it("stages the bytes under the claim and selects nothing", async () => {
    const t = setup();
    const bytes = mp4(5000);
    writeFileSync(join(t.root, "assets/a.mp4"), bytes);
    const before = { view: t.store.read(), state: t.db.prepare("SELECT * FROM background_state").all() };
    const { generation } = t.store.claim("acme:theme");
    const outcome = await t.stage(generation, file("./assets/a.mp4"));
    expect(outcome).toEqual({
      ok: true,
      content: assetIdentity(bytes),
      source: { file: "./assets/a.mp4" },
      mime: "video/mp4",
      size: bytes.length,
      via: "fetched",
    });
    expect(stageRows(t.db)).toEqual([
      expect.objectContaining({ asset: "clip", content_hash: assetIdentity(bytes), size: bytes.length, has_bytes: 1, generation }),
    ]);
    // Nothing anyone sees: no library entry, no revision, no seq, no legacy copy change.
    expect(count(t.db, "background_media")).toBe(0);
    const after = t.store.read();
    expect({ revision: after.revision, seq: after.seq, values: after.values }).toEqual({
      revision: before.view.revision,
      seq: before.view.seq,
      values: before.view.values,
    });
    expect(t.db.prepare("SELECT * FROM background_state").all()).toEqual(before.state);
  });

  it.each([
    ["a symlink inside the package that points inside it", "ok"],
    ["a symlinked root directory", "ok"],
    ["a symlink pointing outside the package", "escape"],
    ["a parent directory symlinked outside the package", "escape"],
    ["a directory", "not_a_file"],
    ["a FIFO", "not_a_file"],
    ["a missing file", "not_found"],
    ["a file over 64 MiB", "too_large"],
    ["bytes that are not media", "unsupported_type"],
  ])("%s: %s", async (label, expected) => {
    const t = setup();
    writeFileSync(join(t.root, "assets/real.mp4"), mp4(3000));
    let clip = file("./assets/clip.mp4");
    let supplier = t.supplier;
    switch (label) {
      case "a symlink inside the package that points inside it":
        symlinkSync(join(t.root, "assets/real.mp4"), join(t.root, "assets/clip.mp4"));
        break;
      case "a symlinked root directory":
        symlinkSync(t.root, join(t.base, "linked-theme"));
        supplier = { ...t.supplier, rootDir: join(t.base, "linked-theme") };
        clip = file("./assets/real.mp4");
        break;
      case "a symlink pointing outside the package":
        writeFileSync(join(t.outside, "secret.mp4"), mp4(3000));
        symlinkSync(join(t.outside, "secret.mp4"), join(t.root, "assets/clip.mp4"));
        break;
      case "a parent directory symlinked outside the package":
        writeFileSync(join(t.outside, "clip.mp4"), mp4(3000));
        symlinkSync(t.outside, join(t.root, "linked"));
        clip = file("./linked/clip.mp4");
        break;
      case "a directory":
        mkdirSync(join(t.root, "assets/clip.mp4"));
        break;
      case "a FIFO":
        execFileSync("mkfifo", [join(t.root, "assets/clip.mp4")]);
        break;
      case "a missing file":
        break;
      case "a file over 64 MiB":
        writeFileSync(join(t.root, "assets/clip.mp4"), mp4(64));
        truncateSync(join(t.root, "assets/clip.mp4"), MAX_MEDIA_BYTES + 1);
        break;
      case "bytes that are not media":
        writeFileSync(join(t.root, "assets/clip.mp4"), html());
        break;
    }
    const { generation } = t.store.claim("acme:theme");
    const outcome = await t.stage(generation, clip, { supplier });
    expect(failed(outcome)).toBe(expected);
    if (!outcome.ok) {
      expect(outcome).toMatchObject({ source: { file: (clip as { file: string }).file } });
      expect(stageRows(t.db), "a failure stores nothing").toEqual([]);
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
    writeFileSync(join(t.root, "assets/clip.mp4"), mp4(3000));
    writeFileSync(join(t.outside, "clip.mp4"), mp4(3001));
    const { generation } = t.store.claim("acme:theme");
    expect(failed(await t.stage(generation, file("./assets/clip.mp4")))).toBe("escape");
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
    writeFileSync(join(t.root, "assets/clip.mp4"), mp4(3000));
    writeFileSync(join(t.outside, "clip.mp4"), mp4(3001));
    const { generation } = t.store.claim("acme:theme");
    expect(failed(await t.stage(generation, file("./assets/clip.mp4")))).toBe("escape");
  });

  it("refuses a final component swapped to a symlink after the path check", async () => {
    const t = setup({
      deps: {
        beforeOpen: (real) => {
          rmSync(real);
          writeFileSync(join(t.outside, "clip.mp4"), mp4(3001));
          symlinkSync(join(t.outside, "clip.mp4"), real);
        },
      },
    });
    writeFileSync(join(t.root, "assets/clip.mp4"), mp4(3000));
    const { generation } = t.store.claim("acme:theme");
    expect(failed(await t.stage(generation, file("./assets/clip.mp4")))).toBe("escape");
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
        // No /proc: the swap is undone before the path is checked again.
        openedPath: () => {
          undo();
          return null;
        },
      },
    });
    writeFileSync(join(t.root, "assets/clip.mp4"), mp4(3000));
    writeFileSync(join(t.outside, "clip.mp4"), mp4(3001));
    const { generation } = t.store.claim("acme:theme");
    const outcome = await t.stage(generation, file("./assets/clip.mp4"));
    expect(outcome.ok && outcome.content === assetIdentity(mp4(3001)), "the outside file's bytes were staged").toBe(false);
    expect(outcome).toMatchObject({ ok: false, code: "escape", message: expect.stringMatching(/moved outside/) });
  });

  it("opens with O_NOFOLLOW: a final component swapped to a symlink is refused even when the descriptor check passes", async () => {
    let real = "";
    const t = setup({
      deps: {
        beforeOpen: (path) => {
          real = path;
          rmSync(path);
          writeFileSync(join(t.outside, "clip.mp4"), mp4(3001));
          symlinkSync(join(t.outside, "clip.mp4"), path);
        },
        // A descriptor check that reports the checked path, so only the open flag stands.
        openedPath: () => real,
      },
    });
    writeFileSync(join(t.root, "assets/clip.mp4"), mp4(3000));
    const { generation } = t.store.claim("acme:theme");
    const outcome = await t.stage(generation, file("./assets/clip.mp4"));
    expect(outcome.ok && outcome.content === assetIdentity(mp4(3001)), "the outside file's bytes were staged").toBe(false);
    expect(outcome).toMatchObject({ ok: false, code: "escape", message: expect.stringMatching(/changed to a symlink/) });
  });

  it.each([
    ["grew", "too_large"],
    ["shrank", "unavailable"],
    ["was rewritten in place at the same size", "unavailable"],
  ])("refuses a file that %s between the size check and the read: %s", async (change, expected) => {
    const original = mp4(3000);
    const t = setup({
      deps: {
        beforeRead: () => {
          const path = join(t.root, "assets/clip.mp4");
          if (change === "grew") appendFileSync(path, Buffer.alloc(500, 1));
          else if (change === "shrank") truncateSync(path, 2000);
          else {
            const fd = openSync(path, "r+");
            writeSync(fd, webm(3000), 0, 3000, 0);
            closeSync(fd);
            // A distinct modification time, whatever the file system's timestamp granularity.
            utimesSync(path, new Date(), new Date(Date.now() + 60_000));
          }
        },
      },
    });
    writeFileSync(join(t.root, "assets/clip.mp4"), original);
    const { generation } = t.store.claim("acme:theme");
    const outcome = await t.stage(generation, file("./assets/clip.mp4"));
    expect(failed(outcome)).toBe(expected);
    expect(stageRows(t.db)).toEqual([]);
  });

  it("answers a second stage of an unchanged file from the memo, reading no bytes", async () => {
    const t = setup();
    writeFileSync(join(t.root, "assets/a.mp4"), mp4(3000));
    const reads = await countHandleReads(t.root);
    try {
      const first = await t.stage(t.store.claim("acme:theme").generation, file("./assets/a.mp4"));
      expect(first).toMatchObject({ ok: true, via: "fetched" });
      const afterFirst = reads.count;
      expect(afterFirst).toBeGreaterThan(0);
      const second = await t.stage(t.store.claim("acme:theme").generation, file("./assets/a.mp4"));
      expect(second).toMatchObject({ ok: true, content: assetIdentity(mp4(3000)), via: "stage" });
      expect(reads.count - afterFirst, "the memo answered before any read").toBe(0);
    } finally {
      reads.restore();
    }
  });

  it("re-reads a file edited in place under the same version, and keeps the earlier bytes' row", async () => {
    const t = setup();
    const path = join(t.root, "assets/a.mp4");
    writeFileSync(path, mp4(3000));
    const first = await t.stage(t.store.claim("acme:theme").generation, file("./assets/a.mp4"));
    writeFileSync(path, webm(4000));
    const second = await t.stage(t.store.claim("acme:theme").generation, file("./assets/a.mp4"));
    expect(second).toMatchObject({ ok: true, content: assetIdentity(webm(4000)), via: "fetched" });
    expect(first.ok && second.ok && first.content !== second.content).toBe(true);
    expect(stageRows(t.db)).toHaveLength(2);
  });
});

describe("stageClip: a URL", () => {
  it.each([
    ["a redirect to a private address", "blocked"],
    ["a declared size over 64 MiB", "too_large"],
    ["bytes that are not media", "unsupported_type"],
    ["a URL with credentials", "invalid_url"],
    ["a server error", "unavailable"],
  ])("%s: %s", async (label, expected) => {
    let href = URL_A;
    const routes: Record<string, RouteHandler> = {};
    switch (label) {
      case "a redirect to a private address":
        routes[URL_A] = () => redirect("http://internal.test/a.mp4");
        break;
      case "a declared size over 64 MiB":
        routes[URL_A] = () =>
          new Response(new Uint8Array(mp4(64)), { headers: { "content-length": String(MAX_MEDIA_BYTES + 1) } });
        break;
      case "bytes that are not media":
        routes[URL_A] = () => ok(html(), "video/mp4");
        break;
      case "a URL with credentials":
        href = "https://user:secret@cdn.example.com/a.mp4";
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

  it("times out as unavailable", async () => {
    // A server that never answers; the fetch gives up only when its signal aborts.
    const silent = ((_input: unknown, init: RequestInit) =>
      new Promise((_resolve, reject) => init.signal!.addEventListener("abort", () => reject(init.signal!.reason)))) as unknown as typeof fetch;
    const t = setup({ deps: { download: { fetch: silent, lookup: lookupStub(), timeoutMs: 50 } } });
    expect(failed(await t.stage(t.store.claim("acme:theme").generation, url(URL_A)))).toBe("unavailable");
  });

  it("downloads once per supplier version, and again on refetch or a new version", async () => {
    const t = setup({ routes: { [URL_A]: () => ok(mp4(2500)) } });
    const g1 = t.store.claim("acme:theme").generation;
    expect(await t.stage(g1, url(URL_A))).toMatchObject({ ok: true, via: "fetched" });
    const g2 = t.store.claim("acme:theme").generation;
    expect(await t.stage(g2, url(URL_A))).toMatchObject({ ok: true, via: "stage" });
    expect(t.fetch).toHaveBeenCalledTimes(1);
    // Re-tagged to the newer claim, so the quota keeps it.
    expect(stageRows(t.db)).toEqual([expect.objectContaining({ generation: g2, has_bytes: 1 })]);
    await t.stage(t.store.claim("acme:theme").generation, url(URL_A), { refetch: true });
    expect(t.fetch).toHaveBeenCalledTimes(2);
    await t.stage(t.store.claim("acme:theme").generation, url(URL_A), { supplier: { ...t.supplier, version: "1.0.1" } });
    expect(t.fetch).toHaveBeenCalledTimes(3);
  });
});

describe("stageClip: dedupe, the backfill gate and the memo", () => {
  it("records only a memo when the content is already in the library, even with the library full", async () => {
    const bytes = mp4(2500);
    const t = setup({ routes: { [URL_A]: () => ok(bytes) } });
    insertLibrary(t.db, bytes);
    for (let index = 1; index < MAX_LIBRARY_ENTRIES; index += 1) insertLibrary(t.db, png(200 + index));
    const outcome = await t.stage(t.store.claim("acme:theme").generation, url(URL_A));
    expect(outcome).toMatchObject({ ok: true, content: assetIdentity(bytes), via: "library" });
    expect(stageRows(t.db)).toEqual([expect.objectContaining({ has_bytes: 0 })]);
  });

  it("26: waits for the hasher on rows of the same size, so an unhashed duplicate is found", async () => {
    const bytes = mp4(2500);
    const t = setup({ routes: { [URL_A]: () => ok(bytes) } });
    const id = insertLibrary(t.db, bytes, null);
    const outcome = await t.stage(t.store.claim("acme:theme").generation, url(URL_A));
    expect(outcome).toMatchObject({ ok: true, via: "library" });
    expect(t.db.prepare("SELECT content_hash FROM background_media WHERE id = ?").pluck().get(id)).toBe(assetIdentity(bytes));
  });

  it("a re-check that only waited for hashing reuses the bytes in hand instead of downloading again", async () => {
    const bytes = mp4(2500);
    let calls = 0;
    const hasher: Pick<MediaHasher, "hashesFor"> = {
      // The first wait returns before the same-size row is hashed; the gate then asks again.
      hashesFor: async () => {
        calls += 1;
        if (calls === 2) t.db.prepare("UPDATE background_media SET content_hash = ? WHERE content_hash IS NULL").run(assetIdentity(bytes));
      },
    };
    const t = setup({ routes: { [URL_A]: () => ok(bytes) }, deps: { hasher } });
    insertLibrary(t.db, bytes, null);
    const outcome = await t.stage(t.store.claim("acme:theme").generation, url(URL_A));
    expect(outcome).toMatchObject({ ok: true, via: "library" });
    expect(calls).toBe(2);
    expect(t.fetch).toHaveBeenCalledTimes(1);
  });

  it("24: re-reads when the library entry the memo relied on is removed before the stage commit", async () => {
    const bytes = mp4(2500);
    let removeOnWait = false;
    const hasher: Pick<MediaHasher, "hashesFor"> = {
      hashesFor: async () => {
        if (removeOnWait) {
          removeOnWait = false;
          t.db.prepare("DELETE FROM background_media").run();
        }
      },
    };
    const t = setup({ routes: { [URL_A]: () => ok(bytes) }, deps: { hasher } });
    insertLibrary(t.db, bytes);
    expect(await t.stage(t.store.claim("acme:theme").generation, url(URL_A))).toMatchObject({ via: "library" });
    expect(t.fetch).toHaveBeenCalledTimes(1);
    removeOnWait = true;
    const outcome = await t.stage(t.store.claim("acme:theme").generation, url(URL_A));
    expect(outcome).toMatchObject({ ok: true, via: "fetched" });
    expect(t.fetch).toHaveBeenCalledTimes(2);
    expect(stageRows(t.db)).toEqual([expect.objectContaining({ has_bytes: 1 })]);
  });

  it("counts the two re-checks apart: a stale memo's re-read does not use up the wait for a same-size row", async () => {
    const bytes = mp4(2500);
    let waits = 0;
    const hasher: Pick<MediaHasher, "hashesFor"> = {
      hashesFor: async () => {
        waits += 1;
        // Second stage, first wait: the entry the memo relied on goes, so the run reads again.
        if (waits === 2) t.db.prepare("DELETE FROM background_media").run();
        // After the re-read: an older build has added the same bytes, unhashed.
        if (waits === 3) insertLibrary(t.db, bytes, null);
        // The hasher reaches that row only on a later wait.
        if (waits === 5) t.db.prepare("UPDATE background_media SET content_hash = ? WHERE content_hash IS NULL").run(assetIdentity(bytes));
      },
    };
    const t = setup({ routes: { [URL_A]: () => ok(bytes) }, deps: { hasher } });
    insertLibrary(t.db, bytes);
    expect(await t.stage(t.store.claim("acme:theme").generation, url(URL_A))).toMatchObject({ via: "library" });
    // 2: premise gone, read again; 3: gate (first backfill re-check); 4: gate
    // (second, the gate is dropped); 5: hashed, so dedupe still finds the row.
    const outcome = await t.stage(t.store.claim("acme:theme").generation, url(URL_A));
    expect(outcome, "a duplicate was staged").toMatchObject({ ok: true, via: "library" });
    expect(waits).toBe(5);
    expect(t.fetch).toHaveBeenCalledTimes(2);
  });

  it("drops the backfill gate after two re-checks when a same-size row is never hashed, and stages the bytes in hand", async () => {
    const bytes = mp4(2500);
    // Other bytes of the same size, which the hasher never reaches.
    const other = Buffer.from(bytes);
    other[other.length - 1] ^= 0xff;
    let waits = 0;
    const hasher: Pick<MediaHasher, "hashesFor"> = {
      hashesFor: async () => {
        waits += 1;
        // Without the rule the gate would ask forever; fail instead of hanging.
        if (waits > 10) throw new Error("the backfill gate never gave way");
      },
    };
    const t = setup({ routes: { [URL_A]: () => ok(bytes) }, deps: { hasher } });
    const id = insertLibrary(t.db, other, null);
    const outcome = await t.stage(t.store.claim("acme:theme").generation, url(URL_A));
    // 1: gate; 2: gate (second re-check, so it is dropped); 3: staged.
    expect(outcome).toMatchObject({ ok: true, content: assetIdentity(bytes), via: "fetched" });
    expect(waits).toBe(3);
    expect(t.fetch).toHaveBeenCalledTimes(1);
    expect(stageRows(t.db)).toEqual([expect.objectContaining({ content_hash: assetIdentity(bytes), has_bytes: 1 })]);
    // Staging never touches a library row.
    expect(t.db.prepare("SELECT content_hash FROM background_media WHERE id = ?").pluck().get(id)).toBeNull();
  });

  it("fails, never hangs, when the hasher has stopped", async () => {
    const t = setup({ routes: { [URL_A]: () => ok(mp4(2500)) } });
    insertLibrary(t.db, mp4(2500), null);
    t.controller.abort();
    await expect(t.stage(t.store.claim("acme:theme").generation, url(URL_A))).rejects.toThrow(/stopped/);
    expect(stageRows(t.db)).toEqual([]);
  });
});

describe("stageClip: the claim and the quota", () => {
  it("answers superseded before any I/O when the claim has moved", async () => {
    const t = setup({ routes: { [URL_A]: () => ok(mp4(2500)) } });
    const old = t.store.claim("acme:theme").generation;
    t.store.claim("other:theme");
    expect(await t.stage(old, url(URL_A))).toEqual({ ok: false, code: "superseded" });
    expect(t.fetch).not.toHaveBeenCalled();
  });

  it("1: stores nothing when a newer claim lands while the bytes are in flight", async () => {
    const t = setup({
      routes: {
        [URL_A]: () => {
          t.store.claim("other:theme");
          return ok(mp4(2500));
        },
      },
    });
    expect(await t.stage(t.store.claim("acme:theme").generation, url(URL_A))).toEqual({ ok: false, code: "superseded" });
    expect(stageRows(t.db)).toEqual([]);
  });

  it("drops older claims' bytes first, and answers stage_full without changing anything when that is not enough", async () => {
    const quota = { clip: { bytes: 6000, memoRows: 256 } };
    const routes = { "https://cdn.example.com/1.mp4": () => ok(mp4(2500)), "https://cdn.example.com/2.mp4": () => ok(mp4(2600)), "https://cdn.example.com/3.mp4": () => ok(mp4(2700)), "https://cdn.example.com/4.mp4": () => ok(mp4(3500)) };
    const t = setup({ routes, deps: { quota } });
    const g1 = t.store.claim("acme:theme").generation;
    await t.stage(g1, url("https://cdn.example.com/1.mp4"));
    await t.stage(g1, url("https://cdn.example.com/2.mp4"));
    const g2 = t.store.claim("acme:theme").generation;
    // 2500 + 2600 + 2700 > 6000: the oldest older-claim row loses its bytes.
    expect(await t.stage(g2, url("https://cdn.example.com/3.mp4"))).toMatchObject({ ok: true });
    expect(stageRows(t.db).map((row) => [row.size, row.has_bytes])).toEqual([
      [2500, 0],
      [2600, 1],
      [2700, 1],
    ]);
    // 2700 (g2) + 3500 > 6000 even after dropping g1's 2600: refused, nothing changed.
    const before = stageRows(t.db);
    expect(failed(await t.stage(g2, url("https://cdn.example.com/4.mp4")))).toBe("stage_full");
    expect(stageRows(t.db)).toEqual(before);
  });

  it("row 26: the quota drops an older claim's hold on the same content while the new key holds it; the pieces stay", async () => {
    const bytes = mp4(2500);
    const quota = { clip: { bytes: 4000, memoRows: 256 } };
    const t = setup({ routes: { [URL_A]: () => ok(bytes) }, deps: { quota } });
    const g1 = t.store.claim("acme:theme").generation;
    await t.stage(g1, url(URL_A));
    const before = t.db.prepare("SELECT rowid FROM background_chunk ORDER BY rowid").pluck().all();
    // A new version: a new key, the same content; 2 × 2500 > 4000, so g1's hold goes.
    const g2 = t.store.claim("acme:theme").generation;
    expect(await t.stage(g2, url(URL_A), { supplier: { ...t.supplier, version: "2.0.0" } })).toMatchObject({ ok: true, via: "fetched" });
    expect(stageRows(t.db).map((row) => [row.generation, row.has_bytes])).toEqual([
      [g1, 0],
      [g2, 1],
    ]);
    expect(t.db.prepare("SELECT rowid FROM background_chunk ORDER BY rowid").pluck().all()).toEqual(before);
    expectContentInvariant(t.db);
  });

  it("row 27: a dedupe hit on a held row whose library match is in the older layout releases the pieces in that commit", async () => {
    const bytes = mp4(2500);
    const t = setup({ routes: { [URL_A]: () => ok(bytes) } });
    await t.stage(t.store.claim("acme:theme").generation, url(URL_A));
    expect(pieces(t.db, assetIdentity(bytes))).toBe(1);
    // The previous build added the same bytes, hashed, in its own column.
    insertLibrary(t.db, bytes);
    expect(await t.stage(t.store.claim("acme:theme").generation, url(URL_A), { refetch: true })).toMatchObject({ ok: true, via: "library" });
    expect(stageRows(t.db)).toEqual([expect.objectContaining({ has_bytes: 0 })]);
    expect(pieces(t.db, assetIdentity(bytes))).toBe(0);
    expectContentInvariant(t.db);
  });

  it("keeps a separate quota per asset kind, and caps the memo rows", async () => {
    expect(Object.keys(STAGE_QUOTA)).toEqual(["clip"]);
    expect(STAGE_QUOTA.clip).toEqual({ bytes: 128 * 1024 * 1024, memoRows: 256 });
    const quota = { clip: { bytes: 128 * 1024 * 1024, memoRows: 2 } };
    const t = setup({ deps: { quota } });
    const g = t.store.claim("acme:theme").generation;
    for (const size of [2001, 2002, 2003]) {
      const bytes = mp4(size);
      insertLibrary(t.db, bytes);
      writeFileSync(join(t.root, `assets/${size}.mp4`), bytes);
      expect(await t.stage(g, file(`./assets/${size}.mp4`))).toMatchObject({ via: "library" });
    }
    expect(stageRows(t.db).map((row) => row.size)).toEqual([2002, 2003]);
  });
});

describe("presetEntry", () => {
  it("puts a staged clip's content in the preset layer, with the content as its identity", () => {
    const content = assetIdentity(mp4(10)) as `sha256:${string}`;
    expect(presetEntry({ ok: true, content, source: { url: URL_A }, mime: "video/mp4", size: 10, via: "fetched" })).toEqual({
      value: content,
      identity: content,
    });
  });

  it("puts a failure marker in the preset layer, with a failure identity and its outcome recorded", () => {
    const source = { url: URL_A };
    expect(presetEntry({ ok: false, code: "blocked", source, message: "no" })).toEqual({
      value: { failed: "blocked", source },
      identity: failureIdentity("blocked", source),
      asset: { source, identity: failureIdentity("blocked", source), outcome: "blocked" },
    });
  });
});
