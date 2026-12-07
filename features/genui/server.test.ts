// genui.activeSet through the whole plugin on a fake host: the core pack is
// callable on a fresh install, and the answer comes from the same revision
// as the appearance view.
import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";
import { afterEach, describe, expect, it } from "vitest";
import plugin from "../../server";
import type { AppearanceSnapshot } from "../appearance/model";
import { activeSetAnswerSchema, type ActiveSetAnswer } from "./active-answer";
import { BUILTIN_PACKS } from "./engine";
import { managerAnswerSchema } from "./manager";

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

describe("the manager's methods", () => {
  it("read the whole catalog with the built-in libraries, and a component turned off through them leaves the active set", async () => {
    const host = await load();
    const call = (method: string, input: unknown) => host.harness.behavior.callRpc(method, input) as Promise<any>;
    const manager = managerAnswerSchema.parse(await call("genui.manager", null));
    const builtIn = BUILTIN_PACKS.reduce((n, pack) => n + (pack.components ?? []).length, 0);
    expect(manager.totals).toEqual({ installed: builtIn, active: builtIn });
    expect(manager.libraries).toEqual([
      expect.objectContaining({ id: "core", origin: "builtin", removable: false, on: true }),
      expect.objectContaining({ id: "interactive", origin: "builtin", removable: false, on: true }),
    ]);
    expect(await call("genui.manager.details", { id: "core/text@1" })).toMatchObject({ id: "core/text@1", dependants: [] });

    const intent = { kind: "components", ids: ["core/text@1"], on: false };
    const shown = await call("genui.selection", { intent, preview: true });
    expect(shown).toMatchObject({ ok: true, value: { preview: { lost: ["core/text@1"] } } });
    expect((await activeSet(host)).callable.map((c) => c.id)).toContain("core/text@1");
    expect(await call("genui.selection", { intent, preview: false, expect: shown.value.token })).toMatchObject({ ok: true, value: { changed: true } });
    expect((await activeSet(host)).callable.map((c) => c.id)).not.toContain("core/text@1");
    expect(await call("genui.library.remove", { packId: "core", preview: true })).toMatchObject({ ok: false, code: "builtin" });
  });
});
