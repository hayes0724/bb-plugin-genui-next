import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { presetAssets, settingsGroups } from "../settings";
import type { Preset } from "./contract";
import { assetIdentity, canonicalJson, failureIdentity, presetDigest, type DigestInput } from "./digest";
import { readPresetAnswer } from "./envelope";

const contract = { groups: settingsGroups, assets: presetAssets };
const supplier = { pluginId: "theme-paper", version: "1.2.0" };
const clipBytes = Buffer.from("clip bytes, first cut");
const clip = { name: "Sea", file: "./assets/sea.mp4" };

const preset = (rest: Record<string, unknown> = {}): Preset => ({ version: 2, themeId: "paper", ...rest });
const input = (overrides: Partial<DigestInput> = {}): DigestInput => ({
  supplier,
  preset: preset({ clip, settings: { background: { glass: 0.5, fit: "contain" } } }),
  assets: { clip: assetIdentity(clipBytes) },
  ...overrides,
});
const digest = (overrides: Partial<DigestInput> = {}) => presetDigest(contract, input(overrides));

describe("canonicalJson", () => {
  it("sorts object keys at every depth, keeps list order and adds no whitespace", () => {
    expect(canonicalJson({ b: [3, { z: 1, a: null }], a: "x" })).toBe('{"a":"x","b":[3,{"a":null,"z":1}]}');
  });

  it("refuses what JSON cannot hold", () => {
    for (const value of [Number.NaN, Number.POSITIVE_INFINITY, undefined, () => 1, { a: undefined }, [undefined], 1n]) {
      expect(() => canonicalJson(value as never), String(value)).toThrow();
    }
  });
});

describe("assetIdentity", () => {
  it("names bytes by their SHA-256", () => {
    expect(assetIdentity(Buffer.from("abc"))).toBe("sha256:ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad");
  });
});

describe("failureIdentity", () => {
  it("names a failed import by its code and a SHA-256 of its source, and is pinned", () => {
    const source = { file: "./assets/sea.mp4" };
    const sourceHash = createHash("sha256").update('{"file":"./assets/sea.mp4"}').digest("hex");
    expect(failureIdentity("escape", source)).toBe(`failed:escape:sha256:${sourceHash}`);
    expect(failureIdentity("escape", source)).toBe("failed:escape:sha256:e5ecdb43ef797e87ceb062528e132642aa98ba849b6085f6f0dd3caa81c30248");
  });

  it("keeps a preset digest for an asset that keeps failing the same way, and changes it on success or another failure", () => {
    const failed = failureIdentity("blocked", { file: clip.file });
    const still = digest({ assets: { clip: failed } });
    expect(digest({ assets: { clip: failureIdentity("blocked", { file: clip.file }) } })).toBe(still);
    expect(digest({ assets: { clip: failureIdentity("unavailable", { file: clip.file }) } })).not.toBe(still);
    expect(digest()).not.toBe(still);
  });
});

describe("presetDigest", () => {
  it("is a SHA-256 that stays the same for the same input", () => {
    expect(digest()).toMatch(/^sha256:[0-9a-f]{64}$/);
    expect(digest()).toBe(digest());
  });

  it("is pinned, so a release cannot change every theme's digest by accident", () => {
    const canonical =
      `{"assets":{"clip":"${assetIdentity(clipBytes)}"},"form":1,` +
      `"preset":{"clip":{"file":"./assets/sea.mp4","name":"Sea"},"settings":{"background":{"fit":"contain","glass":0.5}},"themeId":"paper","version":2},` +
      `"supplier":{"pluginId":"theme-paper","version":"1.2.0"}}`;
    expect(digest()).toBe(`sha256:${createHash("sha256").update(canonical).digest("hex")}`);
    expect(digest()).toBe("sha256:7a4d28f89f3273fca8ab6db4118eb732e18028e827a0a064c7879cf68c126c3d");
  });

  it("does not depend on key order", () => {
    const reordered = { settings: { background: { fit: "contain", glass: 0.5 } }, clip: { file: clip.file, name: clip.name }, themeId: "paper", version: 2 } as Preset;
    expect(digest({ preset: reordered, supplier: { version: "1.2.0", pluginId: "theme-paper" } })).toBe(digest());
  });

  it("is the same for a version 1 preset and its version 2 equivalent", () => {
    const read = (answer: unknown) => {
      const reading = readPresetAnswer(contract, "paper", answer);
      if (reading.status !== "ok") throw new Error(JSON.stringify(reading));
      return reading.preset;
    };
    const legacy = read({ version: 1, themeId: "paper", clip: null, settings: { background: { glass: 0.5 }, chat: { loader: "bb" } } });
    const current = read({ envelopeVersion: 1, themeId: "paper", status: "ok", preset: preset({ settings: { background: { glass: 0.5 } } }) });
    expect(presetDigest(contract, { supplier, preset: legacy, assets: {} })).toBe(presetDigest(contract, { supplier, preset: current, assets: {} }));
  });

  it.each<[string, Partial<DigestInput>]>([
    ["a leaf value", { preset: preset({ clip, settings: { background: { glass: 0.55, fit: "contain" } } }) }],
    ["a leaf set to its default instead of omitted", { preset: preset({ clip, settings: { background: { glass: 0.5, fit: "contain", opacity: 1 } } }) }],
    ["the clip's file", { preset: preset({ clip: { ...clip, file: "./assets/sea-2.mp4" }, settings: { background: { glass: 0.5, fit: "contain" } } }) }],
    ["the clip's name", { preset: preset({ clip: { ...clip, name: "Ocean" }, settings: { background: { glass: 0.5, fit: "contain" } } }) }],
    ["the clip's bytes", { assets: { clip: assetIdentity(Buffer.from("clip bytes, second cut")) } }],
    ["the supplier's version", { supplier: { ...supplier, version: "1.2.1" } }],
    ["the supplier's plugin id", { supplier: { ...supplier, pluginId: "theme-paper-fork" } }],
    ["the theme id", { preset: preset({ themeId: "paper-dark", clip, settings: { background: { glass: 0.5, fit: "contain" } } }) }],
  ])("changes with %s", (_, overrides) => {
    expect(digest(overrides)).not.toBe(digest());
  });

  it("tells a cleared clip from an omitted one", () => {
    const cleared = presetDigest(contract, { supplier, preset: preset({ clip: null }), assets: {} });
    const omitted = presetDigest(contract, { supplier, preset: preset(), assets: {} });
    expect(cleared).not.toBe(omitted);
  });

  it("needs exactly one identity per file or URL the preset names", () => {
    expect(() => digest({ assets: {} })).toThrow(/clip/);
    expect(() => digest({ assets: { clip: assetIdentity(clipBytes), poster: "sha256:00" } })).toThrow(/poster/);
    expect(() => presetDigest(contract, { supplier, preset: preset({ clip: null }), assets: { clip: "sha256:00" } })).toThrow(/clip/);
    expect(() => digest({ assets: { clip: "" } })).toThrow(/clip/);
  });

  it("refuses a bare URL as an identity: a remote asset needs a revision or a digest of its content", () => {
    const remote = preset({ clip: { name: "Rain", url: "https://example.com/rain.mp4" } });
    for (const identity of ["https://example.com/rain.mp4", "http://example.com/rain.mp4", "rain.mp4", "sha256:"]) {
      expect(() => presetDigest(contract, { supplier, preset: remote, assets: { clip: identity } }), identity).toThrow(/clip/);
    }
    for (const identity of [assetIdentity(clipBytes), "etag:W/abc123", "revision:2026-12-01"]) {
      expect(presetDigest(contract, { supplier, preset: remote, assets: { clip: identity } }), identity).toMatch(/^sha256:/);
    }
  });

  it("refuses a preset the contract does not accept", () => {
    expect(() => digest({ preset: preset({ settings: { background: { glass: 2 } } }) })).toThrow();
    expect(() => digest({ preset: preset({ fonts: [] }) })).toThrow();
  });
});
