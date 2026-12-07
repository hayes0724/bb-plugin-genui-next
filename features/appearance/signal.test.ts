// The theme signal reaches every feature panel: each feature's change
// channel is in one list, and signalAll publishes the commit's {seq, epoch}
// on each.
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { FEATURE_CHANNELS, onFeatureSignal, signalAll, signalFeature } from "./signal";

const FEATURES = join(__dirname, "..");

/**
 * The channel values a model.ts exports, found by the export's name
 * (`*_CHANGED_CHANNEL`). The value must be a string literal in any quote
 * style; anything else throws, so a channel defined another way fails the
 * test instead of being skipped.
 */
function channelsIn(text: string, where: string): string[] {
  return [...text.matchAll(/export const (\w+_CHANGED_CHANNEL)\b([^;\n]*)/g)].map((match) => {
    const value = /^\s*(?::[^=]*)?=\s*(["'`])([^"'`$]+)\1\s*(?:as const)?\s*$/.exec(match[2]!);
    if (value === null) throw new Error(`${where}: ${match[1]} is not a plain string literal, so its channel cannot be checked.`);
    return value[2]!;
  });
}

/** Every feature's exported change channel, by value. */
function exportedChannels(): string[] {
  const found: string[] = [];
  for (const feature of readdirSync(FEATURES, { withFileTypes: true })) {
    if (!feature.isDirectory()) continue;
    let text: string;
    try {
      text = readFileSync(join(FEATURES, feature.name, "model.ts"), "utf8");
    } catch {
      continue;
    }
    found.push(...channelsIn(text, `${feature.name}/model.ts`));
  }
  return found.sort();
}

describe("signalAll", () => {
  it("lists every feature's change channel, so a new feature cannot be missed", () => {
    expect(exportedChannels().length).toBeGreaterThanOrEqual(3);
    expect([...FEATURE_CHANNELS].sort()).toEqual(exportedChannels());
  });

  it("reads a channel in any quote style, and refuses one that is not a plain literal", () => {
    const text = [
      `export const A_CHANGED_CHANNEL = "a:changed";`,
      `export const B_CHANGED_CHANNEL = 'b:changed';`,
      "export const C_CHANGED_CHANNEL = `c:changed`;",
      `export const D_CHANGED_CHANNEL: string = "d:changed" as const;`,
    ].join("\n");
    expect(channelsIn(text, "model.ts")).toEqual(["a:changed", "b:changed", "c:changed", "d:changed"]);
    expect(() => channelsIn("export const E_CHANGED_CHANNEL = OTHER;", "model.ts")).toThrow(/E_CHANGED_CHANNEL/);
    expect(() => channelsIn("export const F_CHANGED_CHANNEL = `f:${x}`;", "model.ts")).toThrow(/F_CHANGED_CHANNEL/);
  });

  it("publishes the commit's {seq, epoch} once on every channel", () => {
    const publish = vi.fn();
    signalAll({ realtime: { publish } }, { seq: 7, epoch: "e1" });
    expect(publish.mock.calls.map(([channel]) => channel).sort()).toEqual([...FEATURE_CHANNELS].sort());
    for (const [, payload] of publish.mock.calls) expect(payload).toEqual({ seq: 7, epoch: "e1" });
  });

  it("still publishes on every other channel when one publish throws, then throws", () => {
    const publish = vi.fn((channel: string) => {
      if (channel === FEATURE_CHANNELS[0]) throw new Error("publish failed");
    });
    expect(() => signalAll({ realtime: { publish } }, { seq: 7, epoch: "e1" })).toThrow("publish failed");
    expect(publish.mock.calls.map(([channel]) => channel).sort()).toEqual([...FEATURE_CHANNELS].sort());
  });
});

describe("signalFeature", () => {
  it("publishes a feature's commit on its own channels only, then tells the listeners of the same host", () => {
    const publish = vi.fn();
    const bb = { realtime: { publish } };
    const other = { realtime: { publish: vi.fn() } };
    const heard: unknown[] = [];
    const elsewhere: unknown[] = [];
    onFeatureSignal(bb, (view) => heard.push(view));
    onFeatureSignal(other, (view) => elsewhere.push(view));
    signalFeature(bb, ["chat:changed", "appearance:changed"], { seq: 7, epoch: "e1" });
    expect(publish.mock.calls).toEqual([
      ["chat:changed", { seq: 7, epoch: "e1" }],
      ["appearance:changed", { seq: 7, epoch: "e1" }],
    ]);
    expect(heard).toEqual([{ seq: 7, epoch: "e1" }]);
    expect(elsewhere).toEqual([]);
  });

  it("when a publish throws: tries the other channels, tells no listener, then throws", () => {
    const publish = vi.fn((channel: string) => {
      if (channel === "chat:changed") throw new Error("publish failed");
    });
    const bb = { realtime: { publish } };
    const heard: unknown[] = [];
    onFeatureSignal(bb, (view) => heard.push(view));
    expect(() => signalFeature(bb, ["chat:changed", "appearance:changed"], { seq: 7, epoch: "e1" })).toThrow("publish failed");
    expect(publish.mock.calls.map(([channel]) => channel)).toEqual(["chat:changed", "appearance:changed"]);
    expect(heard).toEqual([]);
  });

  it("stops telling a listener once it unsubscribes", () => {
    const bb = { realtime: { publish: vi.fn() } };
    const heard: unknown[] = [];
    const off = onFeatureSignal(bb, (view) => heard.push(view));
    off();
    signalFeature(bb, ["chat:changed"], { seq: 7, epoch: "e1" });
    expect(heard).toEqual([]);
  });
});
