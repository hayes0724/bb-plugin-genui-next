// @vitest-environment jsdom
import { describe, expect, it } from "vitest";
import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";
import { loadPluginApp } from "@get-bb/plugin-sdk/testing/app";
import plugin from "./server";

describe("plugin shell", () => {
  it("loads the server entry and registers the genui-next CLI", async () => {
    const { bb, harness } = createFakePluginHost({ pluginId: "genui-next" });
    await plugin(bb);
    expect(harness.registrations.cli?.name).toBe("genui-next");
    const help = await harness.behavior.runCli(["--help"]);
    expect(help.exitCode).toBe(0);
    await harness.lifecycle.dispose();
  });

  it("loads the app entry", async () => {
    const app = await loadPluginApp(() => import("./app"));
    expect(app).toBeDefined();
  });
});
