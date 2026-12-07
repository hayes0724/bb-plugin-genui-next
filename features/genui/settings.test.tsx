// @vitest-environment jsdom
//
// Settings → Generative UI over the whole plugin on a fake host: its
// sections in order, each labelled by its own heading, and the manager
// reading the built-in libraries.
import { cleanup, screen } from "@testing-library/react";
import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";
import { loadPluginApp, renderSlot } from "@get-bb/plugin-sdk/testing/app";
import { afterEach, describe, expect, it } from "vitest";
import plugin from "../../server";
import { detailSection } from "../app";
import { CLEAR_HEADING } from "./clear-memory";

type Host = ReturnType<typeof createFakePluginHost>;
const hosts: Host[] = [];
afterEach(async () => {
  cleanup();
  await Promise.all(hosts.splice(0).map((host) => host.harness.lifecycle.dispose()));
});

describe("Settings → Generative UI", () => {
  it("shows Availability, Components, Style and the remembered card data in that order, each a section named by its heading", async () => {
    const host = createFakePluginHost({
      pluginId: "genui-next",
      sdk: { projects: { list: async () => [] }, plugins: { list: async () => ({ plugins: [] }) } } as never,
    });
    hosts.push(host);
    await plugin(host.bb);
    await loadPluginApp(() => import("../../app"));
    const rpc = Object.fromEntries(host.harness.registrations.rpcMethods.map((method) => [method, (input: unknown) => host.harness.behavior.callRpc(method, input)]));
    renderSlot(detailSection("genui")!, {}, { rpc: rpc as never });
    expect(await screen.findByText(/^\d+ installed · \d+ active$/)).toBeTruthy();
    await screen.findByRole("radiogroup", { name: "Density" });
    expect(screen.getAllByRole("region").map((section) => section.getAttribute("aria-labelledby") && document.getElementById(section.getAttribute("aria-labelledby")!)!.textContent)).toEqual(["Availability", "Components", "Style", CLEAR_HEADING]);
  });
});
