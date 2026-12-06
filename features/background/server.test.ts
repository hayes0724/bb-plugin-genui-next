import { afterEach, describe, expect, it } from "vitest";
import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";
import plugin from "../../server";
import { serverFeatures } from "../server";
import { runMigrations } from "../migrations";
import { ensureAppearanceHead, openAppearanceStore } from "../appearance/server";
import { registerBackgroundServer as registerFeature, nameFromUrl } from "./server";

/** Registers the feature directly, after the migrations and the appearance head the root entry starts. */
const registerBackgroundServer: typeof registerFeature = (bb, deps) => {
  runMigrations(bb);
  ensureAppearanceHead(bb);
  return registerFeature(bb, deps);
};
import { serveMedia } from "./media";
import { lookupMedia, readRange } from "./content-store";
import { assetIdentity } from "../contract/digest";
import {
  DEFAULT_SETTINGS,
  MAX_CHUNK_BYTES,
  MAX_LIBRARY_ENTRIES,
  MAX_MEDIA_BYTES,
  UPLOAD_EXPIRY_MS,
  type Snapshot,
} from "./model";
import { randomBytes } from "node:crypto";
import {
  fetchStub,
  html,
  jpeg,
  lookupStub,
  mp4,
  ok,
  png,
  redirect,
  webm,
  webp,
} from "./test-helpers";

const CLIP = "https://example.com/media/cyberpunk-night-city.960x540.mp4";

type Host = ReturnType<typeof createFakePluginHost>;
const hosts: Host[] = [];

/** Loads the whole plugin (root server.ts) over a fake host with stubbed network. */
async function load(
  routes: Parameters<typeof fetchStub>[0] = {},
  lookup = lookupStub(),
  extra: Partial<Parameters<typeof registerBackgroundServer>[1]> = {},
) {
  const fetch = fetchStub(routes);
  const host = createFakePluginHost({ pluginId: "genui-next" });
  hosts.push(host);
  // The root entry registers the feature with real network seams; register
  // the feature directly here so the stubs apply.
  const feature = registerBackgroundServer(host.bb, { fetch, lookup, downloadTimeoutMs: 2000, ...extra });
  return { ...host, fetch, feature };
}

afterEach(async () => {
  await Promise.all(hosts.splice(0).map((host) => host.harness.lifecycle.dispose()));
});

const rpc = <T = Snapshot>(host: Host, method: string, input?: unknown) =>
  host.harness.behavior.callRpc(`background.${method}`, input) as Promise<T>;

async function refusal(promise: Promise<unknown>) {
  try {
    await promise;
  } catch (error) {
    return error as { code: string; message: string; issues?: Array<{ message: string }> };
  }
  throw new Error("expected the call to be refused");
}

function backgroundChanged(host: Host) {
  return host.harness.inspection.realtimeSignals.filter(
    (signal) => signal.channel === "background:changed",
  ).length;
}

describe("storage", () => {
  it("applies the migrations and creates the media, piece, stage, state, upload, and chunk tables", async () => {
    const host = await load();
    const tables = host.bb.storage
      .database()
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE 'background_%' ORDER BY name")
      .all()
      .map((row) => (row as { name: string }).name);
    expect(tables).toEqual([
      "background_chunk",
      "background_media",
      "background_stage",
      "background_state",
      "background_upload",
      "background_upload_chunk",
    ]);
  });

  it("stores the content hash with an entry added from a URL, in the same insert", async () => {
    const bytes = mp4(9000);
    const host = await load({ [CLIP]: () => ok(bytes) });
    const snapshot = await rpc(host, "addFromUrl", { url: CLIP });
    const row = host.bb.storage
      .database()
      .prepare("SELECT content_hash, origin FROM background_media WHERE id = ?")
      .get(snapshot.activeId) as { content_hash: string; origin: string | null };
    expect(row).toEqual({ content_hash: assetIdentity(bytes), origin: null });
  });

  it("is idempotent across a reload", async () => {
    const host = await load();
    await rpc(host, "updateSettings", { opacity: 0.5 });
    const reloaded = await host.harness.lifecycle.reload((bb) => {
      registerBackgroundServer(bb);
    });
    const snapshot = (await reloaded.harness.behavior.callRpc("background.get", null)) as Snapshot;
    expect(snapshot.settings.opacity).toBe(0.5);
  });
});

describe("rpc get", () => {
  it("returns defaults, no active entry, and an empty library", async () => {
    const host = await load();
    expect(await rpc(host, "get")).toEqual({
      settings: DEFAULT_SETTINGS,
      activeId: null,
      library: [],
      revision: 1,
      seq: 1,
      epoch: expect.any(String),
    });
    expect(backgroundChanged(host)).toBe(0);
  });

  it("starts from defaults over a corrupt settings row and drops unknown keys", async () => {
    // background_state is read only at start: as the seed, or as what an older
    // build wrote since. Write it before the first start, as an older build would.
    for (const [stored, expected] of [
      ["{not json", DEFAULT_SETTINGS],
      [JSON.stringify({ opacity: 0.4, retired: true }), { ...DEFAULT_SETTINGS, opacity: 0.4 }],
    ] as const) {
      const host = createFakePluginHost({ pluginId: "genui-next" });
      hosts.push(host);
      runMigrations(host.bb);
      host.bb.storage
        .database()
        .prepare("INSERT INTO background_state (id, settings, active_id) VALUES (1, ?, NULL)")
        .run(stored);
      await plugin(host.bb);
      expect((await rpc(host, "get")).settings, stored).toEqual(expected);
    }
  });
});

describe("rpc addFromUrl", () => {
  it("stores an mp4, makes it active, names it from the URL, and publishes", async () => {
    const host = await load({ [CLIP]: () => ok(mp4(8192), "video/mp4") });
    const snapshot = await rpc(host, "addFromUrl", { url: CLIP });
    expect(snapshot.library).toHaveLength(1);
    const [entry] = snapshot.library;
    expect(entry).toMatchObject({
      name: "cyberpunk-night-city.960x540",
      kind: "video",
      mime: "video/mp4",
      size: 8192,
      source: "url",
      sourceUrl: CLIP,
    });
    expect(entry?.id).toMatch(/^[0-9a-f]{24}$/);
    expect(entry?.url).toBe(`/api/v1/plugins/genui-next/http/background/media?id=${entry?.id}`);
    expect(snapshot.activeId).toBe(entry?.id);
    expect(backgroundChanged(host)).toBe(1);
    // Bytes never travel over RPC.
    expect(JSON.stringify(snapshot)).not.toContain("bytes");
  });

  it.each([
    ["video/webm", webm(), "video"],
    ["image/png", png(), "image"],
    ["image/jpeg", jpeg(), "image"],
    ["image/webp", webp(), "image"],
  ])("accepts %s and decides the type from its bytes", async (mime, body, kind) => {
    const url = "https://example.com/file.bin";
    const host = await load({ [url]: () => ok(body, "application/octet-stream") });
    const entry = (await rpc(host, "addFromUrl", { url })).library[0];
    expect(entry).toMatchObject({ mime, kind });
  });

  it("uses an explicit name, trimmed and capped at 120 characters", async () => {
    const host = await load({ [CLIP]: () => ok(mp4()) });
    const snapshot = await rpc(host, "addFromUrl", { url: CLIP, name: `  ${"x".repeat(200)}  ` });
    expect(snapshot.library[0]?.name).toBe("x".repeat(120));
  });

  it("falls back to `Background <n>` when the URL has no file name", async () => {
    const url = "https://example.com/";
    const host = await load({ [url]: () => ok(png()) });
    expect((await rpc(host, "addFromUrl", { url })).library[0]?.name).toBe("Background 1");
  });

  it("names the entry after the final URL, following redirects", async () => {
    const host = await load({
      "https://short.example/x": () => redirect("https://cdn.example/files/My%20Clip.v2.webm"),
      "https://cdn.example/files/My%20Clip.v2.webm": () => ok(webm()),
    });
    const snapshot = await rpc(host, "addFromUrl", { url: "https://short.example/x" });
    expect(snapshot.library[0]).toMatchObject({
      name: "My Clip.v2",
      sourceUrl: "https://short.example/x",
    });
  });

  it("puts the newest entry first and makes it active", async () => {
    const host = await load({
      "https://example.com/a.mp4": () => ok(mp4()),
      "https://example.com/b.png": () => ok(png()),
    });
    await rpc(host, "addFromUrl", { url: "https://example.com/a.mp4" });
    const snapshot = await rpc(host, "addFromUrl", { url: "https://example.com/b.png" });
    expect(snapshot.library.map((entry) => entry.name)).toEqual(["b", "a"]);
    expect(snapshot.activeId).toBe(snapshot.library[0]?.id);
  });

  it("refuses wrong magic bytes with the unsupported_type reason and changes nothing", async () => {
    const host = await load({ [CLIP]: () => ok(html(), "video/mp4") });
    await rpc(host, "updateSettings", { opacity: 0.6 });
    const before = backgroundChanged(host);
    const error = await refusal(rpc(host, "addFromUrl", { url: CLIP }));
    expect(error.code).toBe("invalid");
    expect(error.issues?.[0]?.message).toBe("unsupported_type");
    expect(error.message).toMatch(/supported type/);
    const after = await rpc(host, "get");
    expect(after.library).toEqual([]);
    expect(after.activeId).toBeNull();
    expect(after.settings.opacity).toBe(0.6);
    expect(backgroundChanged(host)).toBe(before);
  });

  it("refuses a body over 64 MB with too_large", async () => {
    const host = await load({
      [CLIP]: () =>
        new Response(new Uint8Array(16), {
          headers: { "content-length": String(64 * 1024 * 1024 + 1) },
        }),
    });
    const error = await refusal(rpc(host, "addFromUrl", { url: CLIP }));
    expect(error).toMatchObject({ code: "invalid" });
    expect(error.issues?.[0]?.message).toBe("too_large");
  });

  it("refuses more than five redirects", async () => {
    const hops = Object.fromEntries(
      [0, 1, 2, 3, 4, 5].map((index) => [
        `https://example.com/r${index}`,
        () => redirect(`/r${index + 1}`),
      ]),
    );
    const host = await load(hops);
    const error = await refusal(rpc(host, "addFromUrl", { url: "https://example.com/r0" }));
    expect(error.issues?.[0]?.message).toBe("fetch_failed");
    expect(error.message).toMatch(/redirected more than 5 times/);
  });

  it.each([
    ["loopback", "127.0.0.1"],
    ["10/8", "10.0.0.7"],
    ["172.16/12", "172.20.1.1"],
    ["192.168/16", "192.168.1.9"],
    ["link-local", "169.254.169.254"],
    ["::1", "::1"],
    ["fc00::/7", "fd00::5"],
    ["fe80::/10", "fe80::2"],
  ])("refuses a host that resolves to %s with blocked_host", async (_label, address) => {
    const host = await load({ [CLIP]: () => ok(mp4()) }, lookupStub({ "example.com": [address] }));
    const error = await refusal(rpc(host, "addFromUrl", { url: CLIP }));
    expect(error.code).toBe("invalid");
    expect(error.issues?.[0]?.message).toBe("blocked_host");
    expect(error.message).toMatch(/private or local network/);
    expect(host.fetch).not.toHaveBeenCalled();
  });

  it("refuses an unusable URL with invalid_url", async () => {
    const host = await load();
    for (const url of ["nonsense", "ftp://example.com/a.mp4", "https://u:p@example.com/a.mp4"]) {
      const error = await refusal(rpc(host, "addFromUrl", { url }));
      expect(error.code).toBe("invalid");
      expect(error.issues?.[0]?.message).toBe("invalid_url");
    }
  });

  it("refuses an unreachable URL with fetch_failed", async () => {
    const host = await load();
    const error = await refusal(rpc(host, "addFromUrl", { url: "https://example.com/gone.mp4" }));
    expect(error.issues?.[0]?.message).toBe("fetch_failed");
    expect(error.message).toMatch(/404/);
  });

  it("refuses a download that outlives the timeout with `timeout`", async () => {
    const fetch = (async (_input: unknown, init?: RequestInit) =>
      new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => reject(init.signal?.reason));
      })) as typeof globalThis.fetch;
    const host = createFakePluginHost({ pluginId: "genui-next" });
    hosts.push(host);
    registerBackgroundServer(host.bb, { fetch, lookup: lookupStub(), downloadTimeoutMs: 30 });
    const error = await refusal(rpc(host, "addFromUrl", { url: CLIP }));
    expect(error.issues?.[0]?.message).toBe("timeout");
  });

  it("refuses a 33rd entry with library_full before downloading anything", async () => {
    const host = await load({ [CLIP]: () => ok(mp4()) });
    const db = host.bb.storage.database();
    const insert = db.prepare(
      "INSERT INTO background_media (id, name, kind, mime, size, bytes, source, source_url, created_at) VALUES (?, ?, 'image', 'image/png', 1, x'00', 'upload', NULL, ?)",
    );
    for (let index = 0; index < MAX_LIBRARY_ENTRIES; index += 1) {
      insert.run(index.toString(16).padStart(24, "0"), `n${index}`, index);
    }
    const error = await refusal(rpc(host, "addFromUrl", { url: CLIP }));
    expect(error.code).toBe("invalid");
    expect(error.issues?.[0]?.message).toBe("library_full");
    expect(host.fetch).not.toHaveBeenCalled();
    expect((await rpc(host, "get")).library).toHaveLength(MAX_LIBRARY_ENTRIES);
  });

  it("re-checks the cap when two adds race", async () => {
    const host = await load({
      "https://example.com/a.mp4": () => ok(mp4()),
      "https://example.com/b.mp4": () => ok(mp4()),
    });
    const db = host.bb.storage.database();
    const insert = db.prepare(
      "INSERT INTO background_media (id, name, kind, mime, size, bytes, source, source_url, created_at) VALUES (?, ?, 'image', 'image/png', 1, x'00', 'upload', NULL, ?)",
    );
    for (let index = 0; index < MAX_LIBRARY_ENTRIES - 1; index += 1) {
      insert.run(index.toString(16).padStart(24, "0"), `n${index}`, index);
    }
    const results = await Promise.allSettled([
      rpc(host, "addFromUrl", { url: "https://example.com/a.mp4" }),
      rpc(host, "addFromUrl", { url: "https://example.com/b.mp4" }),
    ]);
    expect(results.map((result) => result.status).sort()).toEqual(["fulfilled", "rejected"]);
    expect((await rpc(host, "get")).library).toHaveLength(MAX_LIBRARY_ENTRIES);
  });

  it("validates the input shape", async () => {
    const host = await load();
    expect((await refusal(rpc(host, "addFromUrl", { url: "" }))).code).toBe("invalid_input");
    expect((await refusal(rpc(host, "addFromUrl", { nope: 1 }))).code).toBe("invalid_input");
  });
});

describe("rpc updateSettings, setActive, rename, remove, reset", () => {
  async function withTwo() {
    const host = await load({
      "https://example.com/a.mp4": () => ok(mp4()),
      "https://example.com/b.png": () => ok(png()),
    });
    await rpc(host, "addFromUrl", { url: "https://example.com/a.mp4" });
    const snapshot = await rpc(host, "addFromUrl", { url: "https://example.com/b.png" });
    const [b, a] = snapshot.library;
    return { host, a: a!, b: b! };
  }

  it("updateSettings merges a partial patch, persists it, and publishes", async () => {
    const host = await load();
    const snapshot = await rpc(host, "updateSettings", { opacity: 0.4, scope: "new-thread" });
    expect(snapshot.settings).toEqual({ ...DEFAULT_SETTINGS, opacity: 0.4, scope: "new-thread" });
    const again = await rpc(host, "updateSettings", { glass: 0.5 });
    expect(again.settings).toEqual({ ...DEFAULT_SETTINGS, opacity: 0.4, scope: "new-thread", glass: 0.5 });
    expect((await rpc(host, "get")).settings).toEqual(again.settings);
    expect(backgroundChanged(host)).toBe(2);
  });

  it.each([
    [{ opacity: 0.05 }],
    [{ opacity: 1.5 }],
    [{ glass: -0.1 }],
    [{ scope: "everywhere" }],
    [{ fit: "stretch" }],
    [{ enabled: "yes" }],
    [{ unknown: true }],
  ])("updateSettings refuses %j as invalid_input and changes nothing", async (patch) => {
    const host = await load();
    const error = await refusal(rpc(host, "updateSettings", patch));
    expect(error.code).toBe("invalid_input");
    expect((await rpc(host, "get")).settings).toEqual(DEFAULT_SETTINGS);
    expect(backgroundChanged(host)).toBe(0);
  });

  it("setActive switches the entry, accepts null, and refuses an unknown id", async () => {
    const { host, a, b } = await withTwo();
    expect((await rpc(host, "setActive", { id: a.id })).activeId).toBe(a.id);
    expect((await rpc(host, "setActive", { id: null })).activeId).toBeNull();
    expect((await rpc(host, "setActive", { id: b.id })).activeId).toBe(b.id);
    const before = backgroundChanged(host);
    const error = await refusal(rpc(host, "setActive", { id: "0".repeat(24) }));
    expect(error.code).toBe("not_found");
    expect(backgroundChanged(host)).toBe(before);
    expect((await rpc(host, "get")).activeId).toBe(b.id);
  });

  it("rename trims, validates, and refuses an unknown id", async () => {
    const { host, a } = await withTwo();
    const snapshot = await rpc(host, "rename", { id: a.id, name: "  Night city  " });
    expect(snapshot.library.find((entry) => entry.id === a.id)?.name).toBe("Night city");
    expect((await refusal(rpc(host, "rename", { id: a.id, name: "   " }))).code).toBe("invalid_input");
    expect((await refusal(rpc(host, "rename", { id: a.id, name: "x".repeat(121) }))).code).toBe(
      "invalid_input",
    );
    expect((await refusal(rpc(host, "rename", { id: "f".repeat(24), name: "x" }))).code).toBe("not_found");
  });

  it("remove of the active entry clears active_id", async () => {
    const { host, a, b } = await withTwo();
    expect((await rpc(host, "get")).activeId).toBe(b.id);
    const snapshot = await rpc(host, "remove", { id: b.id });
    expect(snapshot.activeId).toBeNull();
    expect(snapshot.library.map((entry) => entry.id)).toEqual([a.id]);
    const row = host.bb.storage
      .database()
      .prepare("SELECT active_id FROM background_state WHERE id = 1")
      .get() as { active_id: string | null };
    expect(row.active_id).toBeNull();
  });

  it("remove of another entry keeps the active one; an unknown id is not_found", async () => {
    const { host, a, b } = await withTwo();
    expect((await rpc(host, "remove", { id: a.id })).activeId).toBe(b.id);
    expect((await refusal(rpc(host, "remove", { id: a.id }))).code).toBe("not_found");
  });

  it("reset restores default settings and keeps the library and active entry", async () => {
    const { host, b } = await withTwo();
    await rpc(host, "updateSettings", { opacity: 0.3, enabled: false, glass: 1 });
    const snapshot = await rpc(host, "reset");
    expect(snapshot.settings).toEqual(DEFAULT_SETTINGS);
    expect(snapshot.library).toHaveLength(2);
    expect(snapshot.activeId).toBe(b.id);
  });

  it("every mutation publishes background:changed exactly once", async () => {
    const host = await load({ "https://example.com/a.mp4": () => ok(mp4()) });
    const steps: Array<[string, unknown]> = [
      ["updateSettings", { glass: 0.2 }],
      ["addFromUrl", { url: "https://example.com/a.mp4" }],
    ];
    let expected = 0;
    for (const [method, input] of steps) {
      await rpc(host, method, input);
      expected += 1;
      expect(backgroundChanged(host)).toBe(expected);
    }
    const id = (await rpc(host, "get")).library[0]!.id;
    for (const [method, input] of [
      ["rename", { id, name: "renamed" }],
      ["setActive", { id: null }],
      ["setActive", { id }],
      ["reset", null],
      ["remove", { id }],
    ] as Array<[string, unknown]>) {
      await rpc(host, method, input);
      expected += 1;
      expect(backgroundChanged(host)).toBe(expected);
    }
    await rpc(host, "get");
    expect(backgroundChanged(host)).toBe(expected);
  });
});

/**
 * Puts a library row back in the layout an older build stored: its bytes in
 * its own column, no pieces. The hasher has already finished its pass over an
 * empty library, so nothing converts it again during the test.
 */
function toOlderLayout(host: Host, id: string, bytes: Buffer): void {
  const db = host.bb.storage.database();
  const hash = db.prepare("SELECT content_hash FROM background_media WHERE id = ?").pluck().get(id) as string;
  db.transaction(() => {
    db.prepare("UPDATE background_media SET bytes = ?, chunked = NULL WHERE id = ?").run(bytes, id);
    db.prepare("DELETE FROM background_chunk WHERE content_hash = ?").run(hash);
  })();
}

describe.each(["chunked", "older"] as const)("GET and HEAD /background/media (%s layout)", (layout) => {
  async function stored(body = mp4(1000)) {
    const host = await load({ [CLIP]: () => ok(body, "video/mp4") });
    const entry = (await rpc(host, "addFromUrl", { url: CLIP })).library[0]!;
    await host.feature.hasher.hashesFor();
    if (layout === "older") toOlderLayout(host, entry.id, body);
    expect(
      host.bb.storage.database().prepare("SELECT chunked FROM background_media WHERE id = ?").pluck().get(entry.id),
    ).toBe(layout === "chunked" ? 1 : null);
    const fetchMedia = (method: string, headers: Record<string, string> = {}, id = entry.id) =>
      host.harness.behavior.fetchHttp(method, `/background/media?id=${id}`, { method, headers });
    return { host, entry, body, fetchMedia };
  }

  it("answers 200 with the full body and the contract headers", async () => {
    const { body, fetchMedia } = await stored();
    const response = await fetchMedia("GET");
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toBe("video/mp4");
    expect(response.headers.get("accept-ranges")).toBe("bytes");
    expect(response.headers.get("cache-control")).toBe("private, max-age=31536000, immutable");
    expect(response.headers.get("x-content-type-options")).toBe("nosniff");
    expect(response.headers.get("content-security-policy")).toBe("default-src 'none'");
    expect(response.headers.get("content-length")).toBe(String(body.length));
    expect(Buffer.from(await response.arrayBuffer()).equals(body)).toBe(true);
  });

  it("answers Range bytes=0-99 with 206, 100 bytes, and a correct Content-Range", async () => {
    const { body, fetchMedia } = await stored();
    const response = await fetchMedia("GET", { Range: "bytes=0-99" });
    expect(response.status).toBe(206);
    expect(response.headers.get("content-range")).toBe("bytes 0-99/1000");
    expect(response.headers.get("content-length")).toBe("100");
    expect(response.headers.get("accept-ranges")).toBe("bytes");
    const payload = Buffer.from(await response.arrayBuffer());
    expect(payload).toHaveLength(100);
    expect(payload.equals(body.subarray(0, 100))).toBe(true);
  });

  it("slices from the middle with the right bytes (substr is 1-based)", async () => {
    const { body, fetchMedia } = await stored();
    const response = await fetchMedia("GET", { Range: "bytes=500-599" });
    expect(response.headers.get("content-range")).toBe("bytes 500-599/1000");
    expect(Buffer.from(await response.arrayBuffer()).equals(body.subarray(500, 600))).toBe(true);
  });

  it("clamps an end past the file and serves open-ended and suffix ranges", async () => {
    const { body, fetchMedia } = await stored();
    const clamped = await fetchMedia("GET", { Range: "bytes=900-5000" });
    expect(clamped.status).toBe(206);
    expect(clamped.headers.get("content-range")).toBe("bytes 900-999/1000");
    expect(Buffer.from(await clamped.arrayBuffer()).equals(body.subarray(900))).toBe(true);

    const open = await fetchMedia("GET", { Range: "bytes=990-" });
    expect(open.headers.get("content-range")).toBe("bytes 990-999/1000");

    const suffix = await fetchMedia("GET", { Range: "bytes=-10" });
    expect(suffix.status).toBe(206);
    expect(suffix.headers.get("content-range")).toBe("bytes 990-999/1000");
    expect(Buffer.from(await suffix.arrayBuffer()).equals(body.subarray(990))).toBe(true);

    const bigSuffix = await fetchMedia("GET", { Range: "bytes=-99999" });
    expect(bigSuffix.headers.get("content-range")).toBe("bytes 0-999/1000");
  });

  it("answers an unsatisfiable range with 416 and `bytes */size`", async () => {
    const { fetchMedia } = await stored();
    for (const range of ["bytes=1000-1100", "bytes=5000-", "bytes=-0"]) {
      const response = await fetchMedia("GET", { Range: range });
      expect(response.status).toBe(416);
      expect(response.headers.get("content-range")).toBe("bytes */1000");
      expect(await response.text()).toBe("");
    }
  });

  it("answers a multi-range request with the full 200 body", async () => {
    const { body, fetchMedia } = await stored();
    const response = await fetchMedia("GET", { Range: "bytes=0-9,20-29" });
    expect(response.status).toBe(200);
    expect(response.headers.get("content-range")).toBeNull();
    expect(Buffer.from(await response.arrayBuffer()).equals(body)).toBe(true);
  });

  it("ignores a malformed or non-bytes Range header", async () => {
    const { fetchMedia } = await stored();
    for (const range of ["items=0-9", "bytes=abc", "bytes=9-3", "bytes=-"]) {
      expect((await fetchMedia("GET", { Range: range })).status).toBe(200);
    }
  });

  it("cuts an open-ended range to a bounded response so a big file is not copied whole", async () => {
    const big = mp4(5 * 1024 * 1024);
    const { fetchMedia } = await stored(big);
    const response = await fetchMedia("GET", { Range: "bytes=0-" });
    expect(response.status).toBe(206);
    expect(response.headers.get("content-range")).toBe(
      `bytes 0-${4 * 1024 * 1024 - 1}/${big.length}`,
    );
    expect((await response.arrayBuffer()).byteLength).toBe(4 * 1024 * 1024);
  });

  // The fake host's HEAD dispatch builds an app holding only the HEAD route, so
  // Hono's HEAD-to-GET fallback finds nothing; call the handler's function
  // directly. The live `curl -I` check covers the real router.
  it("answers HEAD with the headers and no body", async () => {
    const { host, entry, body } = await stored();
    const db = host.bb.storage.database();
    const head = serveMedia(db, { id: entry.id, method: "HEAD", range: null });
    expect(head.status).toBe(200);
    expect(head.headers.get("accept-ranges")).toBe("bytes");
    expect(head.headers.get("content-length")).toBe(String(body.length));
    expect(head.headers.get("content-type")).toBe("video/mp4");
    expect(await head.text()).toBe("");

    const ranged = serveMedia(db, { id: entry.id, method: "HEAD", range: "bytes=0-99" });
    expect(ranged.status).toBe(206);
    expect(ranged.headers.get("content-range")).toBe("bytes 0-99/1000");
    expect(ranged.headers.get("content-length")).toBe("100");
    expect(await ranged.text()).toBe("");

    const unsatisfiable = serveMedia(db, { id: entry.id, method: "HEAD", range: "bytes=5000-" });
    expect(unsatisfiable.status).toBe(416);

    expect(serveMedia(db, { id: "0".repeat(24), method: "HEAD", range: null }).status).toBe(404);
  });

  it("registers HEAD alongside GET on /background/media", async () => {
    const { host } = await stored();
    expect(
      host.harness.registrations.httpRoutes.map((route) => `${route.method} ${route.path}`),
    ).toEqual(expect.arrayContaining(["GET /background/media", "HEAD /background/media"]));
  });

  it("answers 404 for a malformed or unknown id, with no media headers", async () => {
    const { fetchMedia } = await stored();
    for (const id of ["nope", "G".repeat(24), "0".repeat(23), "0".repeat(25), "0".repeat(24)]) {
      const response = await fetchMedia("GET", {}, id);
      expect(response.status).toBe(404);
      expect(response.headers.get("accept-ranges")).toBeNull();
      expect(response.headers.get("cache-control")).toBeNull();
    }
  });

  it("answers 404 when the id is missing, and after the entry is removed", async () => {
    const { host, entry, fetchMedia } = await stored();
    expect((await host.harness.behavior.fetchHttp("GET", "/background/media", { method: "GET" })).status).toBe(404);
    await rpc(host, "remove", { id: entry.id });
    expect((await fetchMedia("GET")).status).toBe(404);
  });

  it("serves a still image with its sniffed type", async () => {
    const host = await load({ "https://example.com/p.png": () => ok(png(), "text/html") });
    const entry = (await rpc(host, "addFromUrl", { url: "https://example.com/p.png" })).library[0]!;
    if (layout === "older") toOlderLayout(host, entry.id, png());
    const response = await host.harness.behavior.fetchHttp("GET", `/background/media?id=${entry.id}`, { method: "GET" });
    expect(response.headers.get("content-type")).toBe("image/png");
  });

  it("serves ranges across a 2 MiB piece edge with the right bytes", async () => {
    const big = mp4(5 * 1024 * 1024 + 3);
    const { fetchMedia } = await stored(big);
    const edge = MAX_CHUNK_BYTES;
    for (const [start, end] of [
      [edge - 1, edge],
      [edge - 10, 2 * edge + 10],
      [2 * edge, 2 * edge],
      [big.length - 5, big.length - 1],
    ] as const) {
      const response = await fetchMedia("GET", { Range: `bytes=${start}-${end}` });
      expect(response.status, `${start}-${end}`).toBe(206);
      expect(response.headers.get("content-range")).toBe(`bytes ${start}-${end}/${big.length}`);
      expect(Buffer.from(await response.arrayBuffer()).equals(big.subarray(start, end + 1)), `${start}-${end}`).toBe(true);
    }
    const open = await fetchMedia("GET", { Range: `bytes=${edge + 1}-` });
    expect(open.headers.get("content-range")).toBe(`bytes ${edge + 1}-${big.length - 1}/${big.length}`);
    expect(Buffer.from(await open.arrayBuffer()).equals(big.subarray(edge + 1))).toBe(true);
  });
});

describe("GET /background/media on pieces", () => {
  async function chunked(body: Buffer) {
    const host = await load({ [CLIP]: () => ok(body, "video/mp4") });
    const entry = (await rpc(host, "addFromUrl", { url: CLIP })).library[0]!;
    const db = host.bb.storage.database();
    const hash = db.prepare("SELECT content_hash FROM background_media WHERE id = ?").pluck().get(entry.id) as string;
    const fetchMedia = (range: string) =>
      host.harness.behavior.fetchHttp("GET", `/background/media?id=${entry.id}`, { method: "GET", headers: { Range: range } });
    return { db, hash, fetchMedia };
  }

  it("answers an open-ended range from at most three pieces, never the whole content", async () => {
    const big = mp4(9 * 1024 * 1024);
    const { db, hash, fetchMedia } = await chunked(big);
    // Only the pieces a 4 MiB range from 3 MiB covers are left: 1, 2 and 3.
    db.prepare("DELETE FROM background_chunk WHERE content_hash = ? AND chunk_index NOT BETWEEN 1 AND 3").run(hash);
    const start = 3 * 1024 * 1024;
    const response = await fetchMedia(`bytes=${start}-`);
    expect(response.status).toBe(206);
    expect(Buffer.from(await response.arrayBuffer()).equals(big.subarray(start, start + 4 * 1024 * 1024))).toBe(true);
  });

  it("answers 404, not a short body, when a piece is missing", async () => {
    const big = mp4(3 * 1024 * 1024);
    const { db, hash, fetchMedia } = await chunked(big);
    db.prepare("DELETE FROM background_chunk WHERE content_hash = ? AND chunk_index = 1").run(hash);
    expect((await fetchMedia("bytes=0-99")).status).toBe(206);
    const broken = await fetchMedia(`bytes=${2 * 1024 * 1024}-`);
    expect(broken.status).toBe(404);
    expect(broken.headers.get("accept-ranges")).toBeNull();
  });
});

describe("nameFromUrl", () => {
  it.each([
    ["https://x.test/a/b/clip.mp4", "clip"],
    ["https://x.test/a/clip.final.webm", "clip.final"],
    ["https://x.test/a/My%20Clip.png", "My Clip"],
    ["https://x.test/a/%E0%A4%A.png", "%E0%A4%A"],
    ["https://x.test/a/noext", "noext"],
    ["https://x.test/.hidden", ".hidden"],
    ["https://x.test/a/", "a"],
    ["https://x.test/", null],
    [`https://x.test/${"y".repeat(300)}.mp4`, "y".repeat(120)],
  ])("%s -> %j", (url, expected) => {
    expect(nameFromUrl(new URL(url))).toBe(expected);
  });
});

describe("bb genui-next background CLI", () => {
  async function loaded() {
    const host = await load({
      "https://example.com/a.mp4": () => ok(mp4(2048)),
      "https://example.com/b.png": () => ok(png()),
      "https://example.com/c.png": () => ok(png()),
    });
    // Register the root CLI over this feature, as server.ts does.
    const { defineCli } = await import("@get-bb/plugin-sdk");
    host.bb.cli.register(defineCli({ name: "genui-next", summary: "GenUI Next", commands: host.feature.commands }));
    const run = async (...argv: string[]) => host.harness.behavior.runCli(argv);
    const json = async (...argv: string[]) => JSON.parse((await run(...argv, "--json")).stdout);
    return { host, run, json };
  }

  it("renames by exact name and rejects empty or oversized names", async () => {
    const { run, json } = await loaded();
    await run("background", "add", "https://example.com/a.mp4");
    const result = await json("background", "rename", "A", "Night city");
    expect(result.renamed.name).toBe("Night city");
    expect((await json("background", "list")).library[0].name).toBe("Night city");
    for (const name of [" ", "x".repeat(121)]) {
      expect(await run("background", "rename", "Night city", name)).toMatchObject({ exitCode: 1 });
    }
  });

  it("orders URL adds and uploads using the same injected clock", async () => {
    let now = 100;
    const host = await load({ "https://example.com/a.mp4": () => ok(mp4()) }, lookupStub(), { now: () => now });
    const { uploadId } = await rpc<{ uploadId: string }>(host, "beginUpload", { name: "upload", mime: "", size: 300 });
    await rpc(host, "appendChunk", { uploadId, index: 0, base64: mp4(300).toString("base64") });
    await rpc(host, "finishUpload", { uploadId });
    now = 200;
    const state = await rpc(host, "addFromUrl", { url: "https://example.com/a.mp4" });
    expect(state.library.map((entry) => [entry.name, entry.createdAt])).toEqual([["a", 200], ["upload", 100]]);
  });

  it("`add` stores the clip, prints the new entry, and `status --json` shows it active", async () => {
    const { run, json } = await loaded();
    const added = await run("background", "add", "https://example.com/a.mp4");
    expect(added.exitCode).toBe(0);
    expect(added.stdout).toMatch(/^Added a \([0-9a-f]{24}, video, 2\.0 KB\) and made it active\.$/);

    const status = await json("background", "status");
    expect(status.active).toMatchObject({ name: "a", kind: "video", mime: "video/mp4" });
    expect(status.activeId).toBe(status.active.id);
    expect(status.libraryCount).toBe(1);
    expect(status.settings).toEqual(DEFAULT_SETTINGS);
  });

  it("`add --name` names the entry and `--json` returns it", async () => {
    const { json } = await loaded();
    const result = await json("background", "add", "https://example.com/a.mp4", "--name", "Night city");
    expect(result.added).toMatchObject({ name: "Night city" });
  });

  it("`status` prints a readable summary when nothing is active", async () => {
    const { run } = await loaded();
    const status = await run("background", "status");
    expect(status.stdout).toContain("Active: none");
    expect(status.stdout).toContain("Library: 0 of 32 entries");
  });

  it("`list` marks the active entry and handles an empty library", async () => {
    const { run, json } = await loaded();
    expect((await run("background", "list")).stdout).toMatch(/library is empty/);
    await run("background", "add", "https://example.com/a.mp4");
    await run("background", "add", "https://example.com/b.png");
    const list = await json("background", "list");
    expect(list.library.map((entry: { name: string; active: boolean }) => [entry.name, entry.active])).toEqual([
      ["b", true],
      ["a", false],
    ]);
    const text = (await run("background", "list")).stdout.split("\n");
    expect(text[0]).toMatch(/^\* [0-9a-f]{24}  b  image/);
    expect(text[1]).toMatch(/^ {2}[0-9a-f]{24}  a  video/);
  });

  it("`use` takes an id or an exact name, and refuses unknown or ambiguous names", async () => {
    const { run, json } = await loaded();
    await run("background", "add", "https://example.com/a.mp4");
    await run("background", "add", "https://example.com/b.png");
    const used = await json("background", "use", "A");
    expect(used.active.name).toBe("a");
    const list = await json("background", "list");
    const bId = list.library.find((entry: { name: string }) => entry.name === "b").id;
    expect((await json("background", "use", bId)).active.id).toBe(bId);

    const missing = await run("background", "use", "nope", "--json");
    expect(missing.exitCode).not.toBe(0);
    expect(JSON.parse(missing.stdout)).toMatchObject({ ok: false, error: { code: "not_found" } });

    await run("background", "add", "https://example.com/c.png", "--name", "b");
    const ambiguous = await run("background", "use", "b", "--json");
    expect(ambiguous.exitCode).not.toBe(0);
    expect(JSON.parse(ambiguous.stdout)).toMatchObject({ ok: false, error: { code: "ambiguous" } });
  });

  it("`remove` deletes by name and leaves no background when it was active", async () => {
    const { run, json } = await loaded();
    await run("background", "add", "https://example.com/a.mp4");
    expect((await run("background", "remove", "a")).stdout).toMatch(/^Removed a /);
    const status = await json("background", "status");
    expect(status.active).toBeNull();
    expect(status.libraryCount).toBe(0);
    expect((await run("background", "remove", "a")).exitCode).not.toBe(0);
  });

  it("`enable` and `disable` toggle the master switch", async () => {
    const { json } = await loaded();
    expect((await json("background", "disable")).settings.enabled).toBe(false);
    expect((await json("background", "enable")).settings.enabled).toBe(true);
  });

  it("`set` validates one key and coerces by type", async () => {
    const { run, json } = await loaded();
    expect((await json("background", "set", "opacity", "0.5")).settings.opacity).toBe(0.5);
    expect((await json("background", "set", "halfOnNewThread", "on")).settings.halfOnNewThread).toBe(true);
    expect((await json("background", "set", "scope", "new-thread")).settings.scope).toBe("new-thread");
    expect((await run("background", "set", "pauseOnBlur", "off")).stdout).toBe("pauseOnBlur = false");

    const cases: Array<[string[], string]> = [
      [["set", "opacity", "5"], "invalid"],
      [["set", "opacity", "lots"], "invalid"],
      [["set", "enabled", "maybe"], "invalid"],
      [["set", "scope", "nowhere"], "invalid"],
      [["set", "bogus", "1"], "unknown_key"],
    ];
    for (const [args, code] of cases) {
      const result = await run("background", ...args, "--json");
      expect(result.exitCode, args.join(" ")).not.toBe(0);
      expect(JSON.parse(result.stdout).error.code, args.join(" ")).toBe(code);
    }
    expect((await json("background", "status")).settings.opacity).toBe(0.5);
  });

  it("`reset` restores the defaults and keeps the library", async () => {
    const { json } = await loaded();
    await json("background", "add", "https://example.com/a.mp4");
    await json("background", "set", "glass", "1");
    const reset = await json("background", "reset");
    expect(reset.settings).toEqual(DEFAULT_SETTINGS);
    expect((await json("background", "status")).libraryCount).toBe(1);
  });

  it("reports each refusal with its stable reason as the error code", async () => {
    const { host, run } = await loaded();
    const cases: Array<[string, string]> = [
      ["not a url", "invalid_url"],
      ["https://example.com/missing.mp4", "fetch_failed"],
    ];
    for (const [url, code] of cases) {
      const result = await run("background", "add", url, "--json");
      expect(result.exitCode).not.toBe(0);
      expect(JSON.parse(result.stdout)).toMatchObject({ ok: false, error: { code } });
    }
    expect(host.fetch).toHaveBeenCalledTimes(1);

    const priv = createFakePluginHost({ pluginId: "genui-next" });
    hosts.push(priv);
    const feature = registerBackgroundServer(priv.bb, {
      fetch: fetchStub({}),
      lookup: lookupStub({ "internal.test": ["10.0.0.1"] }),
    });
    const { defineCli } = await import("@get-bb/plugin-sdk");
    priv.bb.cli.register(defineCli({ name: "genui-next", summary: "m", commands: feature.commands }));
    const blocked = await priv.harness.behavior.runCli(["background", "add", "http://internal.test/a.mp4", "--json"]);
    expect(JSON.parse(blocked.stdout)).toMatchObject({ ok: false, error: { code: "blocked_host" } });
    expect(blocked.stderr).toMatch(/private or local network/);
  });

  it("declares every command in the spec's CLI table", async () => {
    const { host } = await loaded();
    expect(Object.keys(host.feature.commands).sort()).toEqual(
      [
        "background add",
        "background disable",
        "background enable",
        "background list",
        "background remove",
        "background rename",
        "background reset",
        "background set",
        "background status",
        "background use",
      ].sort(),
    );
  });
});

/** Feature names, from the registry: `registerBackgroundServer` → `background`. */
const FEATURES = serverFeatures.map((register) =>
  register.name.replace(/^register(\w+)Server$/, "$1").toLowerCase(),
);

describe("root server entry", () => {
  it("registers the background feature and its `bb genui-next background` commands", async () => {
    const host = createFakePluginHost({ pluginId: "genui-next" });
    hosts.push(host);
    await plugin(host.bb);
    expect(host.harness.registrations.rpcMethods).toEqual(
      expect.arrayContaining(
        ["get", "updateSettings", "setActive", "rename", "remove", "addFromUrl", "reset"].map(
          (name) => `background.${name}`,
        ),
      ),
    );
    // Every feature shares one plugin id, so each name in a shared namespace
    // must start with its feature's name or the next feature will collide with it.
    for (const method of host.harness.registrations.rpcMethods) {
      expect(FEATURES, method).toContain(method.split(".")[0]);
    }
    const routes = host.harness.registrations.httpRoutes;
    expect(routes.map((route) => `${route.method} ${route.path}`)).toEqual(
      expect.arrayContaining(["GET /background/media", "HEAD /background/media"]),
    );
    for (const route of routes) expect(FEATURES, route.path).toContain(route.path.split("/")[1]);
    const status = await host.harness.behavior.runCli(["background", "status", "--json"]);
    expect(status.exitCode).toBe(0);
    expect(JSON.parse(status.stdout).libraryCount).toBe(0);
  });
});


// ---- Chunked upload ------------------------------------------------------------

const b64 = (bytes: Buffer) => bytes.toString("base64");

/** Random binary with an mp4 head: NUL and 0xFF bytes throughout, like a real file. */
function binaryMp4(size: number): Buffer {
  const body = randomBytes(size);
  body.fill(0, 100, 140); // a run of NULs
  body.fill(0xff, 200, 240); // and of invalid UTF-8
  Buffer.concat([Buffer.from([0, 0, 0, 0x18]), Buffer.from("ftypmp42")]).copy(body, 0);
  return body;
}

describe("chunked upload", () => {
  async function started(
    bytes: Buffer,
    options: { name?: string; mime?: string; clock?: { now: number } } = {},
  ) {
    const clock = options.clock ?? { now: 1_000_000 };
    const host = await load({}, lookupStub(), { now: () => clock.now });
    const { uploadId } = await rpc<{ uploadId: string }>(host, "beginUpload", {
      name: options.name ?? "My clip",
      mime: options.mime ?? "video/mp4",
      size: bytes.length,
    });
    const append = (index: number, chunk: Buffer) =>
      rpc<{ received: number }>(host, "appendChunk", { uploadId, index, base64: b64(chunk) });
    const sendAll = async () => {
      let last = { received: 0 };
      for (let index = 0; index * MAX_CHUNK_BYTES < bytes.length; index += 1) {
        last = await append(index, bytes.subarray(index * MAX_CHUNK_BYTES, (index + 1) * MAX_CHUNK_BYTES));
      }
      return last;
    };
    const finish = () => rpc(host, "finishUpload", { uploadId });
    const db = host.bb.storage.database();
    const count = (table: string) =>
      (db.prepare(`SELECT count(*) AS n FROM ${table}`).get() as { n: number }).n;
    return { host, uploadId, append, sendAll, finish, db, count, clock };
  }

  it("stores the chunks byte for byte as the entry's pieces, and makes the entry active", async () => {
    const bytes = binaryMp4(5 * 1024 * 1024 + 123); // 3 chunks: 2 MiB, 2 MiB, 1 MiB + 123
    const { host, sendAll, finish, db, count } = await started(bytes, { name: "  Night city  " });
    expect(await sendAll()).toEqual({ received: bytes.length });
    const before = backgroundChanged(host);

    const snapshot = await finish();
    expect(snapshot.library).toHaveLength(1);
    // The hash is taken over the chunks and stored with the bytes.
    expect(db.prepare("SELECT content_hash FROM background_media").pluck().get()).toBe(assetIdentity(bytes));
    expect(snapshot.library[0]).toMatchObject({
      name: "Night city",
      kind: "video",
      mime: "video/mp4",
      size: bytes.length,
      source: "upload",
      sourceUrl: null,
    });
    expect(snapshot.activeId).toBe(snapshot.library[0]?.id);
    expect(backgroundChanged(host)).toBe(before + 1);

    const row = db.prepare("SELECT id, chunked, length(bytes) AS stored FROM background_media").get() as {
      id: string;
      chunked: number;
      stored: number;
    };
    expect(row).toMatchObject({ chunked: 1, stored: 0 });
    const stored = readRange(db, lookupMedia(db, row.id)!, 0, bytes.length - 1);
    expect(stored?.equals(bytes)).toBe(true);
    expect(count("background_upload")).toBe(0);
    expect(count("background_upload_chunk")).toBe(0);
  });

  it("serves exactly what was uploaded, including a range that crosses a chunk boundary", async () => {
    const bytes = binaryMp4(3 * MAX_CHUNK_BYTES + 77);
    const { host, sendAll, finish } = await started(bytes);
    await sendAll();
    const entry = (await finish() as Snapshot).library[0]!;
    const get = (range?: string) =>
      host.harness.behavior.fetchHttp("GET", `/background/media?id=${entry.id}`, {
        method: "GET",
        ...(range === undefined ? {} : { headers: { Range: range } }),
      });
    const full = await get();
    expect(Buffer.from(await full.arrayBuffer()).equals(bytes)).toBe(true);
    const across = await get(`bytes=${MAX_CHUNK_BYTES - 5}-${MAX_CHUNK_BYTES + 5}`);
    expect(across.status).toBe(206);
    expect(Buffer.from(await across.arrayBuffer()).equals(bytes.subarray(MAX_CHUNK_BYTES - 5, MAX_CHUNK_BYTES + 6))).toBe(true);
    // The head holds NUL bytes; a text-typed value would be cut or re-decoded there.
    const head = await get("bytes=90-250");
    expect(Buffer.from(await head.arrayBuffer()).equals(bytes.subarray(90, 251))).toBe(true);
  });

  it("returns the bytes received after each chunk and publishes nothing until finish", async () => {
    const bytes = binaryMp4(2 * MAX_CHUNK_BYTES + 10);
    const { host, append } = await started(bytes);
    expect(await append(0, bytes.subarray(0, MAX_CHUNK_BYTES))).toEqual({ received: MAX_CHUNK_BYTES });
    expect(await append(1, bytes.subarray(MAX_CHUNK_BYTES, 2 * MAX_CHUNK_BYTES))).toEqual({
      received: 2 * MAX_CHUNK_BYTES,
    });
    expect(backgroundChanged(host)).toBe(0);
  });

  it("accepts a file that fits in one short chunk", async () => {
    const bytes = binaryMp4(500);
    const { sendAll, finish } = await started(bytes);
    await sendAll();
    expect((await finish()).library[0]?.size).toBe(500);
  });

  it("stores the type the bytes show, not the type that was declared", async () => {
    const jpegBytes = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), randomBytes(300)]);
    const { sendAll, finish } = await started(jpegBytes, { mime: "image/png" });
    await sendAll();
    expect((await finish()).library[0]).toMatchObject({ mime: "image/jpeg", kind: "image" });
  });

  it("names a nameless upload `Background <n>`", async () => {
    const bytes = binaryMp4(300);
    const { sendAll, finish } = await started(bytes, { name: "   " });
    await sendAll();
    expect((await finish()).library[0]?.name).toBe("Background 1");
  });

  describe("beginUpload", () => {
    it.each([
      ["application/pdf"],
      ["video/quicktime"],
      ["image/gif"],
      ["text/html"],
      [""],
    ])("accepts %j as a MIME hint and decides from bytes at finish", async (mime) => {
      const { sendAll, finish } = await started(binaryMp4(300), { mime });
      await sendAll();
      expect((await finish()).library[0]?.mime).toBe("video/mp4");
    });

    it("refuses a file over 64 MB up front as too_large, and accepts exactly 64 MB", async () => {
      const host = await load();
      const over = await refusal(
        rpc(host, "beginUpload", { name: "x", mime: "video/mp4", size: MAX_MEDIA_BYTES + 1 }),
      );
      expect(over.code).toBe("invalid");
      expect(over.issues?.[0]?.message).toBe("too_large");
      expect(over.message).toMatch(/64\.0 MB/);
      await expect(
        rpc(host, "beginUpload", { name: "x", mime: "video/mp4", size: MAX_MEDIA_BYTES }),
      ).resolves.toHaveProperty("uploadId");
    });

    it("validates the shape of the request", async () => {
      const host = await load();
      for (const input of [
        { name: "x", mime: "video/mp4", size: 0 },
        { name: "x", mime: "video/mp4", size: 1.5 },
        { name: "x", mime: "video/mp4", size: -4 },
        { name: "x", mime: "video/mp4" },
        { name: "x", mime: "video/mp4", size: 10, extra: 1 },
      ]) {
        expect((await refusal(rpc(host, "beginUpload", input))).code, JSON.stringify(input)).toBe("invalid_input");
      }
    });

    it("refuses when the library is full, before any bytes are sent", async () => {
      const host = await load();
      const db = host.bb.storage.database();
      const insert = db.prepare(
        "INSERT INTO background_media (id, name, kind, mime, size, bytes, source, source_url, created_at) VALUES (?, ?, 'image', 'image/png', 1, x'00', 'upload', NULL, ?)",
      );
      for (let index = 0; index < MAX_LIBRARY_ENTRIES; index += 1) {
        insert.run(index.toString(16).padStart(24, "0"), `n${index}`, index);
      }
      const error = await refusal(rpc(host, "beginUpload", { name: "x", mime: "video/mp4", size: 10 }));
      expect(error.issues?.[0]?.message).toBe("library_full");
    });
  });

  describe("appendChunk", () => {
    it("refuses an out-of-order chunk with conflict and keeps what it has", async () => {
      const bytes = binaryMp4(3 * MAX_CHUNK_BYTES);
      const { host, append, finish, count } = await started(bytes);
      const chunk = (index: number) => bytes.subarray(index * MAX_CHUNK_BYTES, (index + 1) * MAX_CHUNK_BYTES);

      const skipped = await refusal(append(1, chunk(1))); // first chunk must be 0
      expect(skipped.code).toBe("conflict");
      expect(skipped.message).toMatch(/in order/);

      await append(0, chunk(0));
      expect((await refusal(append(0, chunk(0)))).code).toBe("conflict"); // a repeat
      expect((await refusal(append(2, chunk(2)))).code).toBe("conflict"); // a gap
      await append(1, chunk(1));
      await append(2, chunk(2));
      expect((await finish()).library).toHaveLength(1);
      expect(count("background_media")).toBe(1);
      expect(backgroundChanged(host)).toBe(1);
    });

    it("refuses a short non-final chunk immediately", async () => {
      const bytes = binaryMp4(MAX_CHUNK_BYTES + 100);
      const { append } = await started(bytes);
      const error = await refusal(append(0, bytes.subarray(0, 1000)));
      expect(error.code).toBe("invalid");
      expect(error.message).toMatch(/except the last/);
      await append(0, bytes.subarray(0, MAX_CHUNK_BYTES));
    });

    it("refuses more bytes than were declared", async () => {
      const bytes = binaryMp4(1000);
      const { append } = await started(bytes);
      const error = await refusal(append(0, Buffer.concat([bytes, bytes.subarray(0, 1)])));
      expect(error.code).toBe("invalid");
      expect(error.message).toMatch(/more than the 1000 bytes declared/);
    });

    it("refuses bad base64, an empty chunk, and a chunk over 2 MiB", async () => {
      const bytes = binaryMp4(4 * MAX_CHUNK_BYTES);
      const { host, uploadId } = await started(bytes);
      const send = (base64: string) => rpc(host, "appendChunk", { uploadId, index: 0, base64 });
      expect((await refusal(send("not base64!!"))).issues?.[0]?.message ?? "invalid").toBe("invalid");
      expect((await refusal(send("abc"))).code).toBe("invalid"); // bad length
      expect((await refusal(send("ab=c"))).code).toBe("invalid"); // misplaced padding
      expect((await refusal(send(""))).code).toBe("invalid_input");
      const tooBig = b64(Buffer.alloc(MAX_CHUNK_BYTES + 3));
      expect((await refusal(send(tooBig))).code).toBe("invalid_input");
    });

    it("refuses an unknown upload with not_found", async () => {
      const host = await load();
      const error = await refusal(
        rpc(host, "appendChunk", { uploadId: "0".repeat(24), index: 0, base64: b64(Buffer.from("hello")) }),
      );
      expect(error.code).toBe("not_found");
    });
  });

  describe("finishUpload", () => {
    it("refuses a mismatched total and keeps the upload so the rest can follow", async () => {
      const bytes = binaryMp4(MAX_CHUNK_BYTES + 300);
      const { host, append, finish, count } = await started(bytes);
      await append(0, bytes.subarray(0, MAX_CHUNK_BYTES));
      const error = await refusal(finish());
      expect(error.code).toBe("invalid");
      expect(error.message).toMatch(/Received 2097152 of 2097452 bytes/);
      expect(count("background_media")).toBe(0);
      expect(count("background_upload")).toBe(1);
      expect(backgroundChanged(host)).toBe(0);

      await append(1, bytes.subarray(MAX_CHUNK_BYTES));
      expect((await finish()).library).toHaveLength(1);
    });

    it("refuses unsupported magic bytes with unsupported_type, stores no media, and frees the upload", async () => {
      const bytes = Buffer.concat([Buffer.from("<!doctype html>"), randomBytes(500)]);
      const { host, sendAll, finish, count } = await started(bytes, { mime: "video/mp4" });
      await sendAll();
      const error = await refusal(finish());
      expect(error.code).toBe("invalid");
      expect(error.issues?.[0]?.message).toBe("unsupported_type");
      expect(count("background_media")).toBe(0);
      expect(count("background_upload")).toBe(0);
      expect(count("background_upload_chunk")).toBe(0);
      expect((await rpc(host, "get")).activeId).toBeNull();
      expect(backgroundChanged(host)).toBe(0);
    });

    it("refuses with library_full if the library filled up meanwhile, keeping the upload", async () => {
      const bytes = binaryMp4(300);
      const { host, sendAll, finish, db, count } = await started(bytes);
      await sendAll();
      const insert = db.prepare(
        "INSERT INTO background_media (id, name, kind, mime, size, bytes, source, source_url, created_at) VALUES (?, ?, 'image', 'image/png', 1, x'00', 'upload', NULL, ?)",
      );
      for (let index = 0; index < MAX_LIBRARY_ENTRIES; index += 1) {
        insert.run(index.toString(16).padStart(24, "0"), `n${index}`, index);
      }
      const error = await refusal(finish());
      expect(error.issues?.[0]?.message).toBe("library_full");
      expect(count("background_media")).toBe(MAX_LIBRARY_ENTRIES);
      expect(count("background_upload")).toBe(1);
      expect(backgroundChanged(host)).toBe(0);
    });

    it("stores the upload's pieces as the entry's, row for row, with its own column empty", async () => {
      const bytes = binaryMp4(2 * MAX_CHUNK_BYTES + 77);
      const { sendAll, finish, db, count } = await started(bytes);
      await sendAll();
      const entry = (await finish()).library[0]!;
      const row = db.prepare("SELECT content_hash, chunked, length(bytes) AS stored FROM background_media WHERE id = ?").get(entry.id);
      expect(row).toEqual({ content_hash: assetIdentity(bytes), chunked: 1, stored: 0 });
      const pieces = db
        .prepare("SELECT chunk_index, bytes FROM background_chunk WHERE content_hash = ? ORDER BY chunk_index")
        .all(assetIdentity(bytes)) as { chunk_index: number; bytes: Buffer }[];
      expect(pieces.map((piece) => piece.chunk_index)).toEqual([0, 1, 2]);
      pieces.forEach((piece) =>
        expect(piece.bytes.equals(bytes.subarray(piece.chunk_index * MAX_CHUNK_BYTES, (piece.chunk_index + 1) * MAX_CHUNK_BYTES))).toBe(true),
      );
      expect(count("background_upload_chunk")).toBe(0);
    });

    it("refuses an upload whose stored pieces do not add up to its size, and frees it", async () => {
      const bytes = binaryMp4(MAX_CHUNK_BYTES + 300);
      const { host, sendAll, finish, db, count } = await started(bytes);
      await sendAll();
      // A hand-made row: appendChunk itself never stores a short piece.
      db.prepare("UPDATE background_upload_chunk SET bytes = substr(bytes, 1, 10) WHERE chunk_index = 0").run();
      const error = await refusal(finish());
      expect(error.issues?.[0]?.message).toBe("invalid");
      expect(count("background_media")).toBe(0);
      expect(count("background_upload")).toBe(0);
      expect(count("background_chunk")).toBe(0);
      expect(backgroundChanged(host)).toBe(0);
    });

    it("shares one set between two uploads of the same bytes; removing either keeps it", async () => {
      const bytes = binaryMp4(MAX_CHUNK_BYTES + 5);
      const first = await started(bytes);
      await first.sendAll();
      const a = (await first.finish()).library[0]!;
      const { uploadId } = await rpc<{ uploadId: string }>(first.host, "beginUpload", { name: "again", mime: "video/mp4", size: bytes.length });
      await rpc(first.host, "appendChunk", { uploadId, index: 0, base64: b64(bytes.subarray(0, MAX_CHUNK_BYTES)) });
      await rpc(first.host, "appendChunk", { uploadId, index: 1, base64: b64(bytes.subarray(MAX_CHUNK_BYTES)) });
      const b = (await rpc(first.host, "finishUpload", { uploadId })).library[0]!;
      expect(first.count("background_chunk")).toBe(2);
      await rpc(first.host, "remove", { id: a.id });
      expect(first.count("background_chunk")).toBe(2);
      const response = await first.host.harness.behavior.fetchHttp("GET", `/background/media?id=${b.id}`, { method: "GET" });
      expect(Buffer.from(await response.arrayBuffer()).equals(bytes)).toBe(true);
      await rpc(first.host, "remove", { id: b.id });
      expect(first.count("background_chunk")).toBe(0);
    });

    it("cannot finish twice", async () => {
      const bytes = binaryMp4(300);
      const { sendAll, finish } = await started(bytes);
      await sendAll();
      await finish();
      expect((await refusal(finish())).code).toBe("not_found");
    });

    it("refuses an unknown upload id", async () => {
      const host = await load();
      expect((await refusal(rpc(host, "finishUpload", { uploadId: "f".repeat(24) }))).code).toBe("not_found");
    });

    it("leaves the settings and the previous active entry alone when it fails", async () => {
      const host = await load({ "https://example.com/a.mp4": () => ok(mp4()) });
      await rpc(host, "addFromUrl", { url: "https://example.com/a.mp4" });
      await rpc(host, "updateSettings", { opacity: 0.4 });
      const before = await rpc(host, "get");
      const { uploadId } = await rpc<{ uploadId: string }>(host, "beginUpload", { name: "x", mime: "video/mp4", size: 20 });
      await rpc(host, "appendChunk", { uploadId, index: 0, base64: b64(Buffer.alloc(20, 0x41)) });
      await refusal(rpc(host, "finishUpload", { uploadId }));
      expect(await rpc(host, "get")).toEqual(before);
    });
  });

  describe("expiry", () => {
    it("treats an upload older than 15 minutes as gone and deletes it", async () => {
      const bytes = binaryMp4(MAX_CHUNK_BYTES + 10);
      const { append, count, clock } = await started(bytes);
      await append(0, bytes.subarray(0, MAX_CHUNK_BYTES));
      expect(count("background_upload")).toBe(1);

      clock.now += UPLOAD_EXPIRY_MS; // exactly 15 minutes: still live
      await expect(append(1, bytes.subarray(MAX_CHUNK_BYTES))).resolves.toEqual({ received: bytes.length });

      clock.now += 1; // one millisecond later it is gone
      const error = await refusal(append(2, bytes.subarray(0, 1)));
      expect(error.code).toBe("not_found");
      expect(count("background_upload")).toBe(0);
      expect(count("background_upload_chunk")).toBe(0);
    });

    it("deletes expired uploads on the next beginUpload and keeps fresh ones", async () => {
      const clock = { now: 1_000_000 };
      const host = await load({}, lookupStub(), { now: () => clock.now });
      const begin = () => rpc<{ uploadId: string }>(host, "beginUpload", { name: "x", mime: "video/mp4", size: 10 });
      const stale = await begin();
      clock.now += UPLOAD_EXPIRY_MS - 1000;
      const fresh = await begin();
      clock.now += 2000; // stale is now 15:01 old, fresh is 0:02 old
      const third = await begin();
      const ids = (host.bb.storage.database().prepare("SELECT id FROM background_upload").all() as { id: string }[]).map((row) => row.id);
      expect(ids).toContain(fresh.uploadId);
      expect(ids).toContain(third.uploadId);
      expect(ids).not.toContain(stale.uploadId);
    });

    it("lets the scheduled sweep remove abandoned uploads without another upload", async () => {
      const clock = { now: 1_000_000 };
      const host = await load({}, lookupStub(), { now: () => clock.now });
      await rpc(host, "beginUpload", { name: "x", mime: "video/mp4", size: 10 });
      expect(host.harness.registrations.schedules.map((schedule) => schedule.name)).toContain("expire-uploads");
      const count = () =>
        (host.bb.storage.database().prepare("SELECT count(*) AS n FROM background_upload").get() as { n: number }).n;
      await host.harness.behavior.runSchedule("expire-uploads");
      expect(count()).toBe(1);
      clock.now += UPLOAD_EXPIRY_MS + 1;
      await host.harness.behavior.runSchedule("expire-uploads");
      expect(count()).toBe(0);
    });
  });

  it("accepts a file of exactly 64 MB across 32 chunks", async () => {
    const bytes = Buffer.alloc(MAX_MEDIA_BYTES, 0x5a);
    Buffer.concat([Buffer.from([0, 0, 0, 0x18]), Buffer.from("ftypmp42")]).copy(bytes, 0);
    const { host, sendAll, finish, db } = await started(bytes);
    expect(await sendAll()).toEqual({ received: MAX_MEDIA_BYTES });
    const snapshot = await finish();
    expect(snapshot.library[0]?.size).toBe(MAX_MEDIA_BYTES);
    const stored = db
      .prepare("SELECT count(*) AS pieces, sum(length(bytes)) AS length FROM background_chunk WHERE content_hash = ?")
      .get(assetIdentity(bytes));
    expect(stored).toEqual({ pieces: 32, length: MAX_MEDIA_BYTES });
    const tail = await host.harness.behavior.fetchHttp("GET", `/background/media?id=${snapshot.library[0]!.id}`, {
      method: "GET",
      headers: { Range: `bytes=${MAX_MEDIA_BYTES - 4}-` },
    });
    expect(tail.headers.get("content-range")).toBe(`bytes ${MAX_MEDIA_BYTES - 4}-${MAX_MEDIA_BYTES - 1}/${MAX_MEDIA_BYTES}`);
  });
});

describe("content hashes filled after start", () => {
  /** A hasher pause the test releases, so rows can be added before it reaches them. */
  function gatedHasher() {
    const waiting: Array<() => void> = [];
    return {
      pause: () => new Promise<void>((resolve) => waiting.push(resolve)),
      /** Releases the hasher until `done` settles. */
      async pump<T>(done: Promise<T>): Promise<T> {
        let settled = false;
        const watched = done.finally(() => {
          settled = true;
        });
        // Awaited below; handled now so a rejection while pumping is not reported as unhandled.
        watched.catch(() => {});
        for (let round = 0; !settled && round < 1000; round += 1) {
          waiting.splice(0).forEach((resolve) => resolve());
          await new Promise((resolve) => setImmediate(resolve));
        }
        return watched;
      },
    };
  }

  const appearanceChanged = (host: Host) =>
    host.harness.inspection.realtimeSignals.filter((signal) => signal.channel === "appearance:changed").length;

  /** An older build's insert: its columns only, so no content hash. */
  function insertAsOlderBuild(host: Host, id: string, bytes: Buffer) {
    host.bb.storage
      .database()
      .prepare(
        `INSERT INTO background_media (id, name, kind, mime, size, bytes, source, source_url, created_at)
         VALUES (?, 'older', 'video', 'video/mp4', ?, ?, 'upload', NULL, 5)`,
      )
      .run(id, bytes.length, bytes);
  }

  it("27: a filled hash that makes the theme's content resolve again commits, rewrites the legacy copy and signals", async () => {
    const gate = gatedHasher();
    const host = await load({}, lookupStub(), { hasher: { pause: gate.pause } });
    const bytes = binaryMp4(3000);
    const { uploadId } = await rpc<{ uploadId: string }>(host, "beginUpload", { name: "P", mime: "video/mp4", size: bytes.length });
    await rpc(host, "appendChunk", { uploadId, index: 0, base64: b64(bytes) });
    const added = await rpc(host, "finishUpload", { uploadId });
    const content = assetIdentity(bytes);

    // The active theme names P's content.
    const store = openAppearanceStore(host.bb);
    const claim = store.claim("acme:theme");
    expect(store.publishPreset({ ...claim, activation: { identity: "acme:theme" }, preset: { "background.media": content } }).ok).toBe(true);
    expect((await rpc(host, "get")).activeId).toBe(added.activeId);

    // While downgraded, an older build stored the same bytes as U, unhashed.
    const U = "ab".repeat(12);
    insertAsOlderBuild(host, U, bytes);
    // Back here, the person removes P before the hasher reaches U: plain.
    const removed = await rpc(host, "remove", { id: added.activeId });
    expect(removed.activeId).toBeNull();
    const before = { background: backgroundChanged(host), appearance: appearanceChanged(host) };

    await gate.pump(host.feature.hasher.hashesFor(bytes.length));

    const after = await rpc(host, "get");
    expect(after.activeId).toBe(U);
    expect(after.seq).toBe(removed.seq + 1);
    expect(after.revision).toBe(removed.revision);
    expect(backgroundChanged(host)).toBe(before.background + 1);
    expect(appearanceChanged(host)).toBe(before.appearance + 1);
    const legacy = host.bb.storage.database().prepare("SELECT active_id FROM background_state WHERE id = 1").pluck().get();
    expect(legacy).toBe(U);
  });

  it("a filled hash that changes nothing resolved commits without a seq bump or a signal", async () => {
    const gate = gatedHasher();
    const host = await load({}, lookupStub(), { hasher: { pause: gate.pause } });
    const bytes = binaryMp4(2000);
    insertAsOlderBuild(host, "cd".repeat(12), bytes);
    const before = await rpc(host, "get");
    const signals = backgroundChanged(host);
    await gate.pump(host.feature.hasher.hashesFor());
    const row = host.bb.storage.database().prepare("SELECT content_hash FROM background_media").pluck().get();
    expect(row).toBe(assetIdentity(bytes));
    expect((await rpc(host, "get")).seq).toBe(before.seq);
    expect(backgroundChanged(host)).toBe(signals);
  });
});
