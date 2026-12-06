// A theme package on a fake host, answering preset.get for three palettes:
// one valid, one with malformed installed data, one without a preset. The
// package still loads (BB applies each palette's CSS from the manifest), the
// malformed palette answers unavailable, and its siblings answer as usual.
// Each answer goes through the host's RPC semantics and GenUI Next's reading.
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { defineRpcContract, type BbPluginApi } from "@get-bb/plugin-sdk";
import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";
import { afterEach, describe, expect, it } from "vitest";
import { z } from "zod";
import { presetAssets, settingsGroups } from "../settings";
import { localThemeIdSchema, presetEnvelopeValidator } from "./contract";
import { presetAnswerSchema, readPresetAnswer } from "./envelope";
import { answerPresetGet } from "./producer";

const here = dirname(fileURLToPath(import.meta.url));
const paper = JSON.parse(readFileSync(join(here, "examples", "paper.json"), "utf8")) as unknown;
const contract = { groups: settingsGroups, assets: presetAssets };

/** What the package installed: paper's preset, a broken one for paper-dark (glass written as text), none for plain. */
const installed: Record<string, unknown> = {
  paper,
  "paper-dark": { version: 2, themeId: "paper-dark", settings: { background: { glass: "0.3" } } },
  plain: null,
};

const presetRpc = defineRpcContract({
  "preset.get": { input: z.strictObject({ themeId: localThemeIdSchema }), output: presetEnvelopeValidator(settingsGroups, presetAssets) },
});

function themePackage(bb: BbPluginApi): void {
  bb.rpc.register(presetRpc, { "preset.get": ({ themeId }) => answerPresetGet(contract, installed, themeId) }, {
    experimental_discoverable: true,
  });
}

const hosts: Array<ReturnType<typeof createFakePluginHost>> = [];
afterEach(async () => {
  await Promise.all(hosts.splice(0).map((host) => host.harness.lifecycle.dispose()));
});

async function loadTheme() {
  const host = createFakePluginHost({ pluginId: "theme-paper" });
  hosts.push(host);
  await themePackage(host.bb);
  return host;
}

/** preset.get as GenUI Next calls it: from another plugin, through the caller's output schema, then read. */
async function callAndRead(host: Awaited<ReturnType<typeof loadTheme>>, themeId: string) {
  const raw = await host.harness.behavior.callRpc("preset.get", { themeId }, {
    experimental_caller: { kind: "plugin", pluginId: "genui-next" },
  });
  return { raw, reading: readPresetAnswer(contract, themeId, presetAnswerSchema.parse(raw)) };
}

describe("a theme package answering preset.get", () => {
  it("loads and publishes preset.get for discovery, malformed data and all", async () => {
    const host = await loadTheme();
    expect(host.harness.registrations.rpcMethods).toEqual(["preset.get"]);
    expect(host.harness.registrations.experimental_publishedRpcMethods.map((entry) => entry.method)).toEqual(["preset.get"]);
  });

  it("answers unavailable for the palette whose installed data is malformed, with the path at fault", async () => {
    const { raw, reading } = await callAndRead(await loadTheme(), "paper-dark");
    expect(raw).toMatchObject({ envelopeVersion: 1, themeId: "paper-dark", status: "unavailable", reason: "invalid_preset", path: "settings.background.glass" });
    expect(reading).toMatchObject({ status: "unavailable", reason: "supplier", supplierReason: "invalid_preset", path: "settings.background.glass" });
  });

  it("still answers its sibling palettes: ok for paper, none for plain", async () => {
    const host = await loadTheme();
    await callAndRead(host, "paper-dark");
    const ok = await callAndRead(host, "paper");
    expect(ok.reading).toMatchObject({ status: "ok", themeId: "paper", values: { "background.glass": 0.2 }, assets: { clip: null }, unsupported: [] });
    expect((await callAndRead(host, "plain")).reading).toEqual({ status: "none", themeId: "plain" });
  });

  it("answers unavailable for an id it does not supply, and refuses a full theme id as input", async () => {
    const host = await loadTheme();
    expect((await callAndRead(host, "ink")).reading).toMatchObject({ status: "unavailable", reason: "supplier", supplierReason: "unknown_theme" });
    await expect(host.harness.behavior.callRpc("preset.get", { themeId: "plugin:theme-paper:paper" })).rejects.toThrow();
  });
});
