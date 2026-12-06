// The theme signal reaches every feature panel: each feature's change
// channel is in one list, and signalAll publishes the commit's {seq, epoch}
// on each.
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { FEATURE_CHANNELS, signalAll } from "./signal";

const FEATURES = join(__dirname, "..");

/** Every `*_CHANGED_CHANNEL` a feature's model.ts exports, by value. */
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
    for (const match of text.matchAll(/export const [A-Z_]+_CHANGED_CHANNEL\s*=\s*"([^"]+)"/g)) found.push(match[1]!);
  }
  return found.sort();
}

describe("signalAll", () => {
  it("lists every feature's change channel, so a new feature cannot be missed", () => {
    expect(exportedChannels().length).toBeGreaterThanOrEqual(3);
    expect([...FEATURE_CHANNELS].sort()).toEqual(exportedChannels());
  });

  it("publishes the commit's {seq, epoch} once on every channel", () => {
    const publish = vi.fn();
    signalAll({ realtime: { publish } }, { seq: 7, epoch: "e1" });
    expect(publish.mock.calls.map(([channel]) => channel).sort()).toEqual([...FEATURE_CHANNELS].sort());
    for (const [, payload] of publish.mock.calls) expect(payload).toEqual({ seq: 7, epoch: "e1" });
  });
});
