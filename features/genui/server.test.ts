// genui.activeSet through the whole plugin on a fake host: the core pack is
// callable on a fresh install, and the answer comes from the same revision
// as the appearance view.
import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";
import { afterEach, describe, expect, it } from "vitest";
import plugin from "../../server";
import type { AppearanceSnapshot } from "../appearance/model";
import { activeSetAnswerSchema, type ActiveSetAnswer } from "./active-answer";

type Host = ReturnType<typeof createFakePluginHost>;
const hosts: Host[] = [];
afterEach(async () => {
  await Promise.all(hosts.splice(0).map((host) => host.harness.lifecycle.dispose()));
});

async function load(): Promise<Host> {
  const host = createFakePluginHost({ pluginId: "genui-next" });
  hosts.push(host);
  await plugin(host.bb);
  return host;
}

const activeSet = (host: Host) => host.harness.behavior.callRpc("genui.activeSet", null) as Promise<ActiveSetAnswer>;
const appearance = (host: Host) => host.harness.behavior.callRpc("appearance.get", null) as Promise<AppearanceSnapshot>;

describe("genui.activeSet", () => {
  it("answers the core and interactive packs as callable on a fresh install, stamped like the appearance view", async () => {
    const host = await load();
    const answer = activeSetAnswerSchema.parse(await activeSet(host));
    expect(answer.callable.map((c) => [c.alias, c.rendererKey])).toEqual([
      ["CoreCardV1", "core.card"],
      ["CoreStackV1", "core.stack"],
      ["CoreTextV1", "core.text"],
      ["CoreTableV1", "core.table"],
      ["InteractiveSliderV1", "interactive.slider"],
      ["InteractiveMetricV1", "interactive.metric"],
      ["InteractiveButtonV1", "interactive.button"],
    ]);
    expect(answer).toMatchObject({ enabled: true, unavailable: [], issues: [] });
    const view = await appearance(host);
    expect({ epoch: answer.epoch, seq: answer.seq, catalogRev: answer.catalogRev }).toEqual({
      epoch: view.epoch,
      seq: view.seq,
      catalogRev: view.catalogRev,
    });
  });

  it("follows the head after another feature commits", async () => {
    const host = await load();
    const before = await activeSet(host);
    await host.harness.behavior.callRpc("chat.updateSettings", { codeChips: false });
    const after = await activeSet(host);
    expect(after.seq).toBeGreaterThan(before.seq);
    expect(after.seq).toBe((await appearance(host)).seq);
  });
});
