// The asset step's map from a preset's asset keys to appearance paths: every
// asset the contract declares has one, and an asset without one is refused
// rather than dropped from the preset layer and the digest.
import { describe, expect, it } from "vitest";
import { presetContract } from "../settings";
import { ASSET_PATHS, createAssetStep } from "./assets";

describe("asset paths", () => {
  it("maps every asset the preset contract declares", () => {
    expect(Object.keys(ASSET_PATHS).sort()).toEqual(presetContract.assets.map((asset) => asset.key).sort());
  });

  it("refuses a preset asset it has no path for", async () => {
    const step = createAssetStep({ stageClip: async () => ({ ok: false, code: "superseded" }) });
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
