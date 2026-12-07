// @vitest-environment jsdom
// Generative UI → Availability over the whole plugin on a fake host: the
// master switch and the project allowlist, each click one write against the
// policy revision, a refused write restoring what is saved, and the line
// saying when changes reach agents.
import { act, cleanup, fireEvent, screen, waitFor } from "@testing-library/react";
import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";
import { loadPluginApp, renderSlot } from "@get-bb/plugin-sdk/testing/app";
import { afterEach, describe, expect, it } from "vitest";
import plugin from "../../server";
import { detailSection, settingsViews } from "../app";
import { APPLY_NOTE } from "./agent/register";
import { ALL_HINT, CHOOSE_PROJECTS, PROJECTS_UNREAD } from "./availability";

type Host = ReturnType<typeof createFakePluginHost>;
const hosts: Host[] = [];
afterEach(async () => {
  cleanup();
  await Promise.all(hosts.splice(0).map((host) => host.harness.lifecycle.dispose()));
});

async function load(): Promise<Host> {
  const host = createFakePluginHost({
    pluginId: "genui-next",
    sdk: {
      projects: { list: async () => [{ id: "p", name: "Payroll" }, { id: "q", name: "Quarterly" }] },
      plugins: { list: async () => ({ plugins: [] }) },
    } as never,
  });
  hosts.push(host);
  await plugin(host.bb);
  return host;
}

type Rpc = Record<string, (input: unknown) => Promise<unknown>>;
const passThrough = (host: Host, override: Partial<Rpc> = {}): Rpc =>
  Object.fromEntries(host.harness.registrations.rpcMethods.map((method) => [method, override[method] ?? ((input: unknown) => host.harness.behavior.callRpc(method, input))]));

async function renderView(rpc: Rpc) {
  await loadPluginApp(() => import("../../app"));
  const slot = renderSlot(detailSection("genui")!, {}, { rpc: rpc as never });
  await screen.findByRole("checkbox", { name: (name) => name.startsWith("Payroll") });
  return slot;
}

const box = (label: string) => screen.getByRole("checkbox", { name: (name) => name.startsWith(label) });
const checked = (label: string) => box(label).getAttribute("aria-checked") === "true";
const MASTER = "Let agents use generative UI";
const ALL = "All projects";
const policyOf = async (host: Host) => ((await host.harness.behavior.callRpc("genui.agent.get", null)) as { policy: unknown }).policy;

describe("Generative UI → Availability", () => {
  it("is a settings view after the others", () => {
    expect(settingsViews.at(-1)).toMatchObject({ id: "genui", label: "Generative UI" });
  });

  it("shows the master on and no project listed on a fresh install, and when changes apply", async () => {
    await renderView(passThrough(await load()));
    expect([checked(MASTER), checked(ALL), checked("Payroll"), checked("Quarterly")]).toEqual([true, false, false, false]);
    expect(screen.getByText(APPLY_NOTE)).toBeTruthy();
  });

  it("writes one project per click against the policy revision", async () => {
    const host = await load();
    await renderView(passThrough(host));
    await act(async () => fireEvent.click(box("Payroll")));
    await waitFor(() => expect(checked("Payroll")).toBe(true));
    expect(await policyOf(host)).toEqual({ enabled: true, projects: ["p"], revision: 2 });
    await act(async () => fireEvent.click(box("Quarterly")));
    await waitFor(async () => expect(await policyOf(host)).toEqual({ enabled: true, projects: ["p", "q"], revision: 3 }));
    await act(async () => fireEvent.click(box("Payroll")));
    await waitFor(async () => expect(await policyOf(host)).toEqual({ enabled: true, projects: ["q"], revision: 4 }));
  });

  it("turns every project on at once, and shows each project on and fixed while it is", async () => {
    const host = await load();
    await renderView(passThrough(host));
    await act(async () => fireEvent.click(box(ALL)));
    await waitFor(() => expect(checked(ALL)).toBe(true));
    expect((await policyOf(host)) as object).toMatchObject({ projects: "all" });
    expect([checked("Payroll"), checked("Quarterly")]).toEqual([true, true]);
    expect(box("Payroll").hasAttribute("disabled") || box("Payroll").getAttribute("aria-disabled") === "true").toBe(true);
  });

  it("turns the master off, and says the projects wait for it", async () => {
    const host = await load();
    await renderView(passThrough(host));
    await act(async () => fireEvent.click(box(MASTER)));
    await waitFor(() => expect(checked(MASTER)).toBe(false));
    expect((await policyOf(host)) as object).toMatchObject({ enabled: false });
    expect(screen.getAllByText("Applies when agent use is on").length).toBeGreaterThan(0);
  });

  it("restores what is saved when a write is refused as stale, and says so", async () => {
    const host = await load();
    let first = true;
    const rpc = passThrough(host, {
      "genui.agent.update": async (input) => {
        if (first) {
          first = false;
          await host.harness.behavior.callRpc("genui.agent.update", { expected: 1, change: { project: "q", on: true } });
        }
        return host.harness.behavior.callRpc("genui.agent.update", input);
      },
    });
    await renderView(rpc);
    await act(async () => fireEvent.click(box("Payroll")));
    await waitFor(() => expect(screen.getByRole("alert").textContent).toContain("changed in another window"));
    expect([checked("Payroll"), checked("Quarterly")]).toEqual([false, true]);
  });

  it("keeps a project the list no longer has, by its ID, so it can be turned off", async () => {
    const host = await load();
    await host.harness.behavior.callRpc("genui.agent.update", { expected: 1, change: { project: "gone", on: true } });
    await renderView(passThrough(host));
    expect(checked("gone")).toBe(true);
    await act(async () => fireEvent.click(box("gone")));
    await waitFor(async () => expect(await policyOf(host)).toEqual({ enabled: true, projects: [], revision: 3 }));
  });

  it("names each checkbox by its title alone, its hints described", async () => {
    await renderView(passThrough(await load()));
    expect(screen.getByRole("checkbox", { name: ALL })).toBeTruthy();
    expect(screen.getByRole("checkbox", { name: MASTER })).toBeTruthy();
    expect(screen.getByRole("checkbox", { name: "Payroll" })).toBeTruthy();
  });

  it("says beside All projects what turning it on and off does", async () => {
    await renderView(passThrough(await load()));
    expect(screen.getByText(ALL_HINT)).toBeTruthy();
    expect(box(ALL).getAttribute("aria-describedby")).toBeTruthy();
    expect(document.getElementById(box(ALL).getAttribute("aria-describedby")!.split(" ")[0]!)?.textContent).toBe(ALL_HINT);
  });

  it("invites the person to choose projects while none is listed, and not once one is", async () => {
    const host = await load();
    await renderView(passThrough(host));
    expect(screen.getByText(CHOOSE_PROJECTS)).toBeTruthy();
    await act(async () => fireEvent.click(box("Payroll")));
    await waitFor(() => expect(screen.queryByText(CHOOSE_PROJECTS)).toBeNull());
  });

  it("says when the projects cannot be listed, keeps the listed ones by ID, and lists them on Retry", async () => {
    const host = await load();
    await host.harness.behavior.callRpc("genui.agent.update", { expected: 1, change: { project: "p", on: true } });
    let fail = true;
    const rpc = passThrough(host, {
      "genui.agent.projects": async (input) => {
        if (fail) throw new Error("projects unavailable");
        return host.harness.behavior.callRpc("genui.agent.projects", input);
      },
    });
    await loadPluginApp(() => import("../../app"));
    renderSlot(detailSection("genui")!, {}, { rpc: rpc as never });
    await screen.findByText(PROJECTS_UNREAD);
    expect(checked("p")).toBe(true);
    expect(screen.queryByRole("checkbox", { name: (name) => name.startsWith("Quarterly") })).toBeNull();
    fail = false;
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "Retry" })));
    await screen.findByRole("checkbox", { name: (name) => name.startsWith("Quarterly") });
    expect(checked("Payroll")).toBe(true);
    expect(screen.queryByText(PROJECTS_UNREAD)).toBeNull();
  });

  it("keeps the projects it knows when a later read fails, and says so", async () => {
    const host = await load();
    let calls = 0;
    const rpc = passThrough(host, {
      "genui.agent.projects": async (input) => {
        calls++;
        if (calls > 1) throw new Error("projects unavailable");
        return host.harness.behavior.callRpc("genui.agent.projects", input);
      },
    });
    const slot = await renderView(rpc);
    expect(screen.queryByRole("button", { name: "Retry" })).toBeNull();
    await slot.behavior.setRealtimeConnectionState("reconnecting");
    await slot.behavior.setRealtimeConnectionState("connected");
    await screen.findByText(PROJECTS_UNREAD);
    expect(calls).toBe(2);
    expect(screen.getByRole("checkbox", { name: (name) => name.startsWith("Quarterly") })).toBeTruthy();
  });

  it("keeps focus on a checkbox toggled from the keyboard", async () => {
    const host = await load();
    await renderView(passThrough(host));
    box("Payroll").focus();
    await act(async () => {
      fireEvent.keyDown(box("Payroll"), { key: " " });
      fireEvent.keyUp(box("Payroll"), { key: " " });
      fireEvent.click(box("Payroll"));
    });
    await waitFor(() => expect(checked("Payroll")).toBe(true));
    expect(document.activeElement).toBe(box("Payroll"));
  });
});
