// The fonts feature over a fake host, through the root server entry: the
// /fonts/file route, the `fonts.*` RPC and the `bb genui-next fonts` CLI.
// Every change commits a new seq before its signals, a library add or remove
// included (design §7, R1), so a client showing the old seq reads again.
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";
import { defineCli } from "@get-bb/plugin-sdk";
import type Database from "better-sqlite3";
import { afterEach, describe, expect, it } from "vitest";
import plugin from "../../server";
import { APPEARANCE_CHANGED_CHANNEL } from "../appearance/model";
import { ensureAppearanceHead, openAppearanceStore } from "../appearance/server";
import { fetchStub, lookupStub, ok } from "../background/test-helpers";
import { assetIdentity } from "../contract/digest";
import { runMigrations } from "../migrations";
import { MAX_FONT_FILES } from "./format";
import { addFontBytes } from "./library";
import { listFaces } from "./store";
import { FONTS_CHANGED_CHANNEL, type FontsSnapshot, type FontsUpdateReply } from "./model";
import { registerFontsServer } from "./server";
import { woff2 } from "./test-helpers";

type Host = ReturnType<typeof createFakePluginHost>;
const hosts: Host[] = [];
const dirs: string[] = [];
afterEach(async () => {
  await Promise.all(hosts.splice(0).map((host) => host.harness.lifecycle.dispose()));
  dirs.splice(0).forEach((dir) => rmSync(dir, { recursive: true, force: true }));
});

/** A working directory with fonts/local.woff2 and fonts/notes.txt inside, and outside/b.woff2 beside it. */
function workingDirectory() {
  const base = mkdtempSync(join(tmpdir(), "fonts-cli-"));
  dirs.push(base);
  const cwd = join(base, "cwd");
  mkdirSync(join(cwd, "fonts"), { recursive: true });
  mkdirSync(join(base, "outside"));
  writeFileSync(join(cwd, "fonts", "local.woff2"), LOCAL);
  writeFileSync(join(cwd, "fonts", "notes.txt"), "not a font");
  writeFileSync(join(base, "outside", "b.woff2"), LOCAL);
  return { base, cwd };
}
const LOCAL = woff2(1300, 31);

const URL_A = "https://fonts.example/inter-400.woff2";
const BYTES_A = woff2(1200, 7);

/** The whole plugin, as BB loads it. */
async function load() {
  const host = createFakePluginHost({ pluginId: "genui-next" });
  hosts.push(host);
  await plugin(host.bb);
  return host;
}

/** The fonts feature alone, with a stubbed network, its CLI registered as server.ts does. */
function loadWithNetwork(routes: Parameters<typeof fetchStub>[0] = { [URL_A]: () => ok(BYTES_A) }) {
  const host = createFakePluginHost({ pluginId: "genui-next" });
  hosts.push(host);
  runMigrations(host.bb);
  ensureAppearanceHead(host.bb);
  const fetch = fetchStub(routes);
  let clock = 1_000;
  const feature = registerFontsServer(host.bb, {}, { download: { fetch, lookup: lookupStub(), timeoutMs: 2000 }, now: () => (clock += 1) });
  host.bb.cli.register(defineCli({ name: "genui-next", summary: "GenUI Next", commands: feature.commands }));
  return Object.assign(host, { fetch });
}

const rpc = <T = FontsSnapshot>(host: Host, method: string, input: unknown = null) =>
  host.harness.behavior.callRpc(`fonts.${method}`, input) as Promise<T>;
const run = (host: Host, ...argv: string[]) => host.harness.behavior.runCli(["fonts", ...argv]);
const json = async (host: Host, ...argv: string[]) => JSON.parse((await run(host, ...argv, "--json")).stdout);
const signals = (host: Host, channel: string) =>
  host.harness.inspection.realtimeSignals.filter((signal) => signal.channel === channel).map((signal) => signal.payload as { seq: number });

async function refusal(promise: Promise<unknown>): Promise<{ code: string; message?: string; issues?: Array<{ message: string }> }> {
  try {
    await promise;
  } catch (error) {
    return error as { code: string; message?: string; issues?: Array<{ message: string }> };
  }
  throw new Error("Expected a refusal.");
}

const db = (host: Host) => host.bb.storage.database() as unknown as Database.Database;

describe("fonts server: route", () => {
  it("registers GET and HEAD /fonts/file with the local auth", async () => {
    const host = await load();
    const routes = host.harness.registrations.httpRoutes.filter((route) => route.path === "/fonts/file");
    expect(routes.map((route) => `${route.method} ${route.auth}`).sort()).toEqual(["GET local", "HEAD local"]);
  });

  it("serves a library file's exact bytes, a 304 on its tag, and a 404 for an unknown address", async () => {
    const host = await load();
    const bytes = woff2(1200, 7);
    addFontBytes(db(host), { family: "Inter", weight: 400, style: "normal", bytes, source: "url", sourceUrl: null });
    const content = assetIdentity(bytes);
    const path = `/fonts/file?content=${content}`;

    const got = await host.harness.behavior.fetchHttp("GET", path, { method: "GET" });
    expect(got.status).toBe(200);
    expect(got.headers.get("content-type")).toBe("font/woff2");
    expect(Buffer.from(await got.arrayBuffer()).equals(bytes)).toBe(true);

    // HEAD is not fetched here: the fake host serves one route per request on
    // a fresh Hono app, and Hono answers HEAD from a GET route, so a HEAD
    // fetch finds none. route.test.ts covers HEAD; the first test, its route.

    const cached = await host.harness.behavior.fetchHttp("GET", path, { method: "GET", headers: { "If-None-Match": `W/"${content}"` } });
    expect(cached.status).toBe(304);

    const unknown = await host.harness.behavior.fetchHttp("GET", `/fonts/file?content=sha256:${"0".repeat(64)}`, { method: "GET" });
    expect(unknown.status).toBe(404);
  });
});

describe("fonts server: RPC", () => {
  it("starts with the overlay on, every role BB's own and an empty library", async () => {
    const host = await load();
    const snapshot = await rpc(host, "get");
    expect(snapshot).toMatchObject({
      settings: { enabled: true, sans: null, mono: null, terminal: null },
      sources: { enabled: "default", sans: "default", mono: "default", terminal: "default" },
      roles: { sans: { kind: "bb" }, mono: { kind: "bb" }, terminal: { kind: "bb" } },
      library: [],
    });
  });

  it("sets each role independently, resolves it, and signals the new seq on both channels after the commit", async () => {
    const host = await load();
    const before = await rpc(host, "get");
    const after = await rpc<FontsUpdateReply>(host, "updateSettings", { mono: "Menlo" });
    expect(after.settings).toMatchObject({ sans: null, mono: "Menlo", terminal: null });
    // With no theme active a plain edit folds into base.
    expect(after.sources.mono).toBe("base");
    expect(after.roles.mono).toEqual({ kind: "system", family: "Menlo", declared: false });
    expect(after.seq).toBeGreaterThan(before.seq);
    expect(signals(host, FONTS_CHANGED_CHANNEL).map((signal) => signal.seq)).toEqual([after.seq]);
    expect(signals(host, APPEARANCE_CHANGED_CHANNEL).map((signal) => signal.seq)).toEqual([after.seq]);

    const terminal = await rpc<FontsUpdateReply>(host, "updateSettings", { terminal: "Iosevka" });
    expect(terminal.settings).toMatchObject({ sans: null, mono: "Menlo", terminal: "Iosevka" });
  });

  it("signals nothing for a write that changes nothing", async () => {
    const host = await load();
    await rpc(host, "updateSettings", { mono: "Menlo" });
    const count = signals(host, FONTS_CHANGED_CHANNEL).length;
    await rpc(host, "updateSettings", { mono: "Menlo" });
    expect(signals(host, FONTS_CHANGED_CHANNEL)).toHaveLength(count);
  });

  it("answers a write on a stale basis with the conflict and the current values, writing nothing", async () => {
    const host = await load();
    const basis = await rpc(host, "get");
    await rpc(host, "updateSettings", { mono: "Menlo" });
    const reply = await rpc<FontsUpdateReply>(host, "updateSettings", {
      mono: "Courier New",
      expected: { epoch: basis.epoch, revision: basis.revision },
    });
    expect(reply.conflict?.conflicts.map((conflict) => conflict.path)).toEqual(["fonts.mono"]);
    expect(reply.settings.mono).toBe("Menlo");
  });

  it("refuses a family name the overlay could not write safely", async () => {
    const host = await load();
    const error = await refusal(rpc(host, "updateSettings", { mono: 'Evil"; } body { color: red' }));
    expect(error.code).toBe("invalid_input");
    expect((await rpc(host, "get")).settings.mono).toBeNull();
  });

  it("adds a font from a URL in a new seq, then a role naming its family resolves to the library with its file", async () => {
    const host = loadWithNetwork();
    const before = await rpc(host, "get");
    const added = await rpc<FontsSnapshot & { outcome: string; face: { id: string; family: string } }>(host, "addFromUrl", {
      url: URL_A,
      family: "Inter",
    });
    expect(added.outcome).toBe("added");
    expect(added.face).toMatchObject({ family: "Inter", weight: "400", style: "normal", sourceUrl: URL_A, origin: null });
    expect(added.library.map((face) => face.id)).toEqual([added.face.id]);
    expect(added.seq).toBeGreaterThan(before.seq);
    expect(signals(host, FONTS_CHANGED_CHANNEL).map((signal) => signal.seq)).toEqual([added.seq]);

    // Matched without ASCII case, as CSS matches; the role keeps its own spelling.
    const set = await rpc<FontsUpdateReply>(host, "updateSettings", { sans: "inter" });
    const content = assetIdentity(BYTES_A);
    expect(set.roles.sans).toMatchObject({
      kind: "library",
      family: "inter",
      faces: [{ content, url: `/api/v1/plugins/genui-next/http/fonts/file?content=${content}`, weight: "400", style: "normal", format: "woff2" }],
    });
  });

  it("answers the same face again as already there, in no new seq", async () => {
    const host = loadWithNetwork();
    const first = await rpc<FontsSnapshot & { outcome: string }>(host, "addFromUrl", { url: URL_A, family: "Inter" });
    const again = await rpc<FontsSnapshot & { outcome: string }>(host, "addFromUrl", { url: URL_A, family: "Inter" });
    expect(again.outcome).toBe("exists");
    expect(again.seq).toBe(first.seq);
    expect(signals(host, FONTS_CHANGED_CHANNEL)).toHaveLength(1);
  });

  it("refuses a failed download with its reason, writing nothing and committing no seq", async () => {
    const host = loadWithNetwork({});
    const before = await rpc(host, "get");
    const error = await refusal(rpc(host, "addFromUrl", { url: URL_A, family: "Inter" }));
    expect([error.code, error.issues?.[0]?.message]).toEqual(["invalid", "fetch_failed"]);
    const after = await rpc(host, "get");
    expect([after.library, after.seq]).toEqual([[], before.seq]);
    expect(signals(host, FONTS_CHANGED_CHANNEL)).toHaveLength(0);
  });

  it("refuses a font past the library's limits as a conflict, with its reason", async () => {
    const host = loadWithNetwork();
    for (let seed = 0; seed < MAX_FONT_FILES; seed += 1) {
      addFontBytes(db(host), { family: `Mine ${seed}`, weight: 400, style: "normal", bytes: woff2(900, 100 + seed), source: "url", sourceUrl: null });
    }
    const error = await refusal(rpc(host, "addFromUrl", { url: URL_A, family: "Inter" }));
    expect([error.code, error.issues?.[0]?.message]).toEqual(["conflict", "full"]);
  });

  it("adds a file the view sent as base64, as a file, and the same bytes again are already there", async () => {
    const host = await load();
    const base64 = LOCAL.toString("base64");
    const added = await rpc<FontsSnapshot & { outcome: string; face: { family: string; content: string; sourceUrl: string | null } }>(host, "addFromFile", {
      base64,
      family: "Local Sans",
      weight: "100 900",
    });
    expect(added.outcome).toBe("added");
    expect(added.face).toMatchObject({ family: "Local Sans", content: assetIdentity(LOCAL), sourceUrl: null });
    expect(signals(host, FONTS_CHANGED_CHANNEL).map((signal) => signal.seq)).toEqual([added.seq]);
    const again = await rpc<FontsSnapshot & { outcome: string }>(host, "addFromFile", { base64, family: "Local Sans", weight: "100 900" });
    expect([again.outcome, again.seq]).toEqual(["exists", added.seq]);
    expect(listFaces(db(host)).map((face) => [face.family, face.source, face.sourceUrl])).toEqual([["Local Sans", "file", null]]);
  });

  it("refuses a sent file that is not intact, not a font, or for a bad face, and one past the cap at the schema", async () => {
    const host = await load();
    const rows: Array<[Record<string, unknown>, string, string | undefined]> = [
      [{ base64: "not base64!", family: "A" }, "invalid", "unsupported_type"],
      // A valid font's base64 with one stray character: a lenient decoder would skip it and add the font.
      [{ base64: `${LOCAL.toString("base64").slice(0, 40)}!${LOCAL.toString("base64").slice(40)}`, family: "A" }, "invalid", "unsupported_type"],
      [{ base64: Buffer.from("not a font").toString("base64"), family: "A" }, "invalid", "unsupported_type"],
      [{ base64: LOCAL.toString("base64"), family: "Evil}" }, "invalid", "invalid_face"],
      [{ base64: LOCAL.toString("base64"), family: "A", style: "oblique" }, "invalid", "invalid_face"],
      [{ base64: "A".repeat(Math.ceil((8 * 1024 * 1024) / 3) * 4 + 4), family: "A" }, "invalid_input", undefined],
    ];
    for (const [input, code, reason] of rows) {
      const error = await refusal(rpc(host, "addFromFile", input));
      expect([error.code, reason === undefined ? undefined : error.issues?.[0]?.message]).toEqual([code, reason]);
    }
    // The stray character is caught by the base64 check, not the font's.
    expect((await refusal(rpc(host, "addFromFile", rows[1]![0]))).message).toBe("The file did not arrive intact. Choose it again.");
    expect((await rpc(host, "get")).library).toEqual([]);
  });

  it("reads a system family the base declares, with no theme active, as not declared by the theme, in the RPC and the CLI", async () => {
    // As after a switch from a theme to a plain palette: the fold keeps the theme's declaration and its role in the base.
    const host = await load();
    const store = openAppearanceStore(host.bb);
    store.transact((tx) => tx.write({ expected: null, set: { "fonts.library": [{ family: "Georgia", system: true }], "fonts.sans": "Georgia" }, cause: "edit" }));
    const view = store.read();
    expect([view.activation, view.layers.preset, view.sources["fonts.library"]]).toEqual([null, null, "base"]);
    expect((await rpc(host, "get")).roles.sans).toEqual({ kind: "system", family: "Georgia", declared: false });
    expect((await run(host, "status")).stdout).toContain("sans: Georgia (base) → system font\n");
  });

  it("removes a face in a new seq, and the role naming it falls to the device", async () => {
    const host = loadWithNetwork();
    const added = await rpc<FontsSnapshot & { face: { id: string } }>(host, "addFromUrl", { url: URL_A, family: "Inter" });
    await rpc(host, "updateSettings", { sans: "Inter" });
    const shown = await rpc(host, "get");
    const removed = await rpc(host, "remove", { id: added.face.id });
    expect(removed.library).toEqual([]);
    expect(removed.seq).toBeGreaterThan(shown.seq);
    expect(removed.roles.sans).toEqual({ kind: "system", family: "Inter", declared: false });
    expect(signals(host, FONTS_CHANGED_CHANNEL).at(-1)?.seq).toBe(removed.seq);
  });

  it("refuses to remove an unknown face as not found", async () => {
    const host = await load();
    expect((await refusal(rpc(host, "remove", { id: "nope" }))).code).toBe("not_found");
  });
});

describe("fonts server: CLI", () => {
  it("sets sans, mono and terminal independently, and `default` returns a role to BB's", async () => {
    const host = await load();
    expect((await run(host, "set", "sans", "Georgia")).stdout).toBe("sans = Georgia → system font");
    await run(host, "set", "mono", "Menlo");
    await run(host, "set", "terminal", "Iosevka Term");
    expect((await json(host, "status")).settings).toMatchObject({ sans: "Georgia", mono: "Menlo", terminal: "Iosevka Term" });
    expect((await run(host, "set", "mono", "default")).stdout).toBe("mono = BB default → BB default");
    expect((await json(host, "status")).settings).toMatchObject({ sans: "Georgia", mono: null, terminal: "Iosevka Term" });
  });

  it("resets one role through `theme inherit`, leaving the others", async () => {
    const host = await load();
    await run(host, "set", "sans", "Georgia");
    await run(host, "set", "mono", "Menlo");
    const inherited = await host.harness.behavior.runCli(["theme", "inherit", "fonts.mono"]);
    expect(inherited.exitCode).toBe(0);
    const status = await json(host, "status");
    expect(status.settings).toMatchObject({ sans: "Georgia", mono: null });
    expect(status.sources).toMatchObject({ sans: "base", mono: "default" });
  });

  it("turns the overlay off and on, keeping each role", async () => {
    const host = await load();
    await run(host, "set", "mono", "Menlo");
    expect((await run(host, "disable")).stdout).toBe("Fonts disabled.");
    expect((await json(host, "status")).settings).toMatchObject({ enabled: false, mono: "Menlo" });
    await run(host, "set", "enabled", "on");
    expect((await json(host, "status")).settings).toMatchObject({ enabled: true, mono: "Menlo" });
    await run(host, "disable");
    expect((await json(host, "enable")).settings.enabled).toBe(true);
  });

  it("shows each role, its source and what it resolves to, and the library's use", async () => {
    const host = await load();
    await run(host, "set", "mono", "Menlo");
    expect((await run(host, "status")).stdout).toBe(
      [
        "Fonts: enabled",
        "sans: BB default (default) → BB default",
        "mono: Menlo (base) → system font",
        "terminal: BB default (default) → BB default",
        "Library: 0 of 256 faces, 0 of 24 files",
      ].join("\n"),
    );
  });

  it("refuses an unknown setting and a bad family, with a hint for the first", async () => {
    const host = await load();
    const unknown = await run(host, "set", "serif", "Georgia");
    expect(unknown.exitCode).toBe(1);
    expect(unknown.stderr).toContain("Valid settings: enabled, sans, mono, terminal.");
    const bad = await run(host, "set", "mono", "A{B}");
    expect(bad.exitCode).toBe(1);
    expect((await json(host, "status")).settings.mono).toBeNull();
  });

  it("adds, lists and removes a face, each change in a new seq a client at the old one reads again and resolves anew", async () => {
    const host = loadWithNetwork();
    await run(host, "set", "sans", "Inter");
    const start = (await rpc(host, "get")).seq;
    expect((await json(host, "status")).roles.sans.kind).toBe("system");

    const added = await json(host, "add", URL_A, "--family", "Inter", "--weight", "100 900");
    expect(added).toMatchObject({ outcome: "added", face: { family: "Inter", weight: "100 900" } });
    const afterAdd = (await rpc(host, "get")).seq;
    expect(afterAdd).toBeGreaterThan(start);
    expect(signals(host, FONTS_CHANGED_CHANNEL).at(-1)?.seq).toBe(afterAdd);
    expect((await rpc(host, "get")).roles.sans).toMatchObject({ kind: "library", family: "Inter" });

    const listed = await json(host, "list");
    expect(listed.map((face: { id: string }) => face.id)).toEqual([added.face.id]);
    expect((await run(host, "list")).stdout).toContain(`${added.face.id}  Inter  100 900 normal  woff2`);

    expect((await run(host, "remove", added.face.id)).stdout).toBe(`Removed ${added.face.id}.`);
    const afterRemove = (await rpc(host, "get")).seq;
    expect(afterRemove).toBeGreaterThan(afterAdd);
    expect(signals(host, FONTS_CHANGED_CHANNEL).at(-1)?.seq).toBe(afterRemove);
    expect((await rpc(host, "get")).roles.sans).toEqual({ kind: "system", family: "Inter", declared: false });
    expect((await run(host, "list")).stdout).toBe("The font library is empty.");
  });

  it("adds a face from a file in its working directory, in a new seq, and the same file again is already there", async () => {
    const host = await load();
    const { cwd } = workingDirectory();
    const start = (await rpc(host, "get")).seq;
    const result = await host.harness.behavior.runCli(["fonts", "add", "--file", "fonts/local.woff2", "--family", "Local Sans", "--json"], { cwd });
    expect(result.exitCode).toBe(0);
    const added = JSON.parse(result.stdout!);
    expect(added).toMatchObject({ outcome: "added", face: { family: "Local Sans", weight: "400", style: "normal", content: assetIdentity(LOCAL), sourceUrl: null, origin: null } });
    expect(listFaces(db(host)).map((face) => [face.family, face.source])).toEqual([["Local Sans", "file"]]);
    const snapshot = await rpc(host, "get");
    expect(snapshot.seq).toBeGreaterThan(start);
    expect(signals(host, FONTS_CHANGED_CHANNEL).at(-1)?.seq).toBe(snapshot.seq);
    const again = await host.harness.behavior.runCli(["fonts", "add", "--file", join(cwd, "fonts", "local.woff2"), "--family", "Local Sans"], { cwd });
    expect(again.stdout).toContain("Already in the library");
    expect((await rpc(host, "get")).seq).toBe(snapshot.seq);
  });

  it("refuses a file it may not or cannot add with its reason and a hint, adding nothing", async () => {
    const host = await load();
    const { base, cwd } = workingDirectory();
    const rows: Array<[string[], string | undefined, string, string]> = [
      [["--file", "../outside/b.woff2"], cwd, "resolves outside the working directory", "font's folder"],
      [["--file", join(base, "outside", "b.woff2")], cwd, "resolves outside the working directory", "font's folder"],
      [["--file", "fonts/none.woff2"], cwd, "is not in the working directory", "machine running BB's server"],
      [["--file", "fonts"], cwd, "is not a regular file", "path of a font file"],
      [["--file", "fonts/notes.txt"], cwd, "isn't a supported font", "WOFF2, WOFF, TTF or OTF"],
      [["--file", "fonts/local.woff2"], undefined, "no working directory", "shell in the font's folder"],
      [["--file", "fonts/local.woff2", URL_A], cwd, "Give a URL or --file, not both.", "fonts add --file"],
      [[], cwd, "Give a URL or --file, not both.", "fonts add --file"],
    ];
    for (const [argv, dir, message, hint] of rows) {
      const result = await host.harness.behavior.runCli(["fonts", "add", ...argv, "--family", "Local Sans"], dir === undefined ? {} : { cwd: dir });
      expect([argv.join(" "), result.exitCode, result.stderr?.includes(message), result.stderr?.includes(hint)]).toEqual([argv.join(" "), 1, true, true]);
    }
    expect((await rpc(host, "get")).library).toEqual([]);
    expect(signals(host, FONTS_CHANGED_CHANNEL)).toHaveLength(0);
  });

  it("refuses removing an unknown face with a hint to list the ids", async () => {
    const host = await load();
    const result = await run(host, "remove", "nope");
    expect(result.exitCode).toBe(1);
    expect(result.stderr).toContain("fonts list");
  });
});
