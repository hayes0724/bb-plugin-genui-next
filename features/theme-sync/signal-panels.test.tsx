// @vitest-environment jsdom
// S1: a theme commit restyles every mounted feature panel without a reload.
// The whole plugin on a fake host, with the real chat and background
// overlays; the theme's publish goes through the commit step, which signals
// every feature channel.
import { cleanup } from "@testing-library/react";
import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";
import { afterEach, describe, expect, it, vi } from "vitest";
import plugin from "../../server";
import { openAppearanceStore } from "../appearance/server";
import { signalAll } from "../appearance/signal";
import { backgroundFixture } from "../background/settings.fixture";
import { expectReadings, type SurfaceMount } from "../contract/round-trip";
import { chatFixture } from "../chat/settings.fixture";
import { commitStep } from "./commit";

type Host = ReturnType<typeof createFakePluginHost>;
const hosts: Host[] = [];
const mounts: SurfaceMount[] = [];
afterEach(async () => {
  await Promise.all(mounts.splice(0).map((mount) => mount.dispose()));
  cleanup();
  vi.restoreAllMocks();
  await Promise.all(hosts.splice(0).map((host) => host.harness.lifecycle.dispose()));
});

describe("S1: a theme switch reaches every feature panel", () => {
  it("restyles the mounted chat and background panels from one commit's signal", async () => {
    const host = createFakePluginHost({ pluginId: "genui-next" });
    hosts.push(host);
    await plugin(host.bb);
    const chat = await chatFixture.surface!.render(host);
    const backdrop = await backgroundFixture.surface!.render(host);
    mounts.push(chat, backdrop);
    const chatReadings = chatFixture.surface!.readings.codeChips!;
    const glassReadings = backgroundFixture.surface!.readings.glass!;
    await expectReadings(chatReadings, "atDefault");
    await expectReadings(glassReadings, "atDefault");

    const store = openAppearanceStore(host.bb);
    const claim = store.claim("acme:plugin:acme:a");
    const outcome = commitStep(
      { store, signal: (view) => signalAll(host.bb, view) },
      {
        kind: "publish",
        input: {
          ...claim,
          activation: { identity: "acme:plugin:acme:a", digest: "sha256:" + "a".repeat(64) },
          preset: { "chat.codeChips": false, "background.glass": 0.5 },
        },
      },
    );
    expect(outcome).toMatchObject({ ok: true, changed: true, signalled: true });

    await chat.update();
    await backdrop.update();
    await expectReadings(chatReadings, "atSample");
    await expectReadings(glassReadings, "atSample");
  });
});
