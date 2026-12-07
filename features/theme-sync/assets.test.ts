// The asset step's map from a preset's asset keys to appearance paths: every
// asset the contract declares has one, and an asset without one is refused
// rather than dropped from the preset layer and the digest.
import { describe, expect, it } from "vitest";
import { presetContract } from "../settings";
import { ASSET_PATHS, FONT_STAGE_CONCURRENCY, createAssetStep } from "./assets";

describe("asset paths", () => {
  it("maps every asset the preset contract declares", () => {
    expect(Object.keys(ASSET_PATHS).sort()).toEqual(presetContract.assets.map((asset) => asset.key).sort());
  });

  it("refuses a preset asset it has no path for", async () => {
    const step = createAssetStep({ stageClip: async () => ({ ok: false, code: "superseded" }), stageFont: async () => ({ ok: false, code: "superseded" }) });
    const reading = { status: "ok", assets: { font: { name: "Mono", file: "./mono.woff2" } } } as never;
    await expect(
      step.prepare({
        reading,
        generation: 1,
        identity: "acme:plugin:acme:a",
        supplier: { pluginId: "acme", version: "1.0.0", rootDir: "/plugins/acme" },
        refetch: () => false,
        signal: new AbortController().signal,
      }),
    ).rejects.toThrow(/font/);
  });
});

describe("the fonts handler", () => {
  const files = (count: number) => Array.from({ length: count }, (_, j) => ({ url: `https://example.com/f${j}.woff2`, weight: 400, style: "normal" }));
  const input = (assets: Record<string, unknown>, refetch: (id: string) => boolean = () => false) => ({
    reading: { status: "ok", assets } as never,
    generation: 1,
    identity: "acme:plugin:acme:a",
    supplier: { pluginId: "acme", version: "1.0.0", rootDir: "/plugins/acme" },
    refetch,
    signal: new AbortController().signal,
  });
  const content = (j: number) => `sha256:${String(j).padStart(64, "0")}` as const;

  it("stages at most three files at once and keeps each outcome in its declared place", async () => {
    let running = 0;
    let most = 0;
    const step = createAssetStep({
      stageClip: async () => ({ ok: false, code: "superseded" }),
      stageFont: async (request) => {
        running += 1;
        most = Math.max(most, running);
        const j = Number(/f(\d+)/.exec("url" in request.source ? request.source.url : "")![1]);
        // Later files finish first, so an order kept by completion would be reversed.
        await new Promise((resolve) => setTimeout(resolve, (8 - j) * 2));
        running -= 1;
        return { ok: true, content: content(j), source: request.source, format: "woff2", size: 100, via: "fetched" };
      },
    });
    const result = await step.prepare(input({ fonts: [{ family: "Sans", files: files(7) }] }));
    // Three in flight at once, the design's limit, not one at a time.
    expect([most, FONT_STAGE_CONCURRENCY]).toEqual([3, 3]);
    expect(result.ok && result.layer["fonts.library"]).toEqual([
      { family: "Sans", files: files(7).map((_, j) => ({ weight: "400", style: "normal", content: content(j) })) },
    ]);
    expect(result.ok && result.identities).toEqual(Object.fromEntries(files(7).map((_, j) => [`fonts/0/${j}`, content(j)])));
  });

  it("asks whether to read again per file, by its reference id", async () => {
    const asked: string[] = [];
    const refetched: string[] = [];
    const step = createAssetStep({
      stageClip: async () => ({ ok: false, code: "superseded" }),
      stageFont: async (request) => {
        if (request.refetch === true) refetched.push("url" in request.source ? request.source.url : "");
        return { ok: true, content: content(0), source: request.source, format: "woff2", size: 100, via: "fetched" };
      },
    });
    await step.prepare(
      input({ fonts: [{ family: "Georgia", system: true }, { family: "Sans", files: files(2) }] }, (id) => {
        asked.push(id);
        return id === "fonts/1/1";
      }),
    );
    expect(asked.sort()).toEqual(["fonts/1/0", "fonts/1/1"]);
    expect(refetched).toEqual(["https://example.com/f1.woff2"]);
  });

  it("is superseded when any file's staging is", async () => {
    const step = createAssetStep({
      stageClip: async () => ({ ok: false, code: "superseded" }),
      stageFont: async (request) =>
        "url" in request.source && request.source.url.endsWith("f1.woff2")
          ? { ok: false, code: "superseded" }
          : { ok: true, content: content(0), source: request.source, format: "woff2", size: 100, via: "fetched" },
    });
    expect(await step.prepare(input({ fonts: [{ family: "Sans", files: files(3) }] }))).toEqual({ ok: false, code: "superseded" });
  });
});
