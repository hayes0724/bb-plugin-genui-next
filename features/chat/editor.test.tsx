// @vitest-environment jsdom
// The Chat settings section over the whole plugin on a fake host: quick
// clicks never flick a checkbox back while its own save is out, and with the
// restyle off each part says it applies only when the restyle is on.
import { act, cleanup, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";
import { loadPluginApp, renderSlot } from "@get-bb/plugin-sdk/testing/app";
import { afterEach, describe, expect, it } from "vitest";
import plugin from "../../server";
import { chatSettings } from "./model";

type Host = ReturnType<typeof createFakePluginHost>;
const hosts: Host[] = [];
afterEach(async () => {
  cleanup();
  await Promise.all(hosts.splice(0).map((host) => host.harness.lifecycle.dispose()));
});

async function load(): Promise<Host> {
  const host = createFakePluginHost({ pluginId: "genui-next" });
  hosts.push(host);
  await plugin(host.bb);
  return host;
}

/** Saves wait here until released, in any order; everything else goes straight to the host. */
function holdSaves(host: Host) {
  const held: Array<{ input: unknown; release: () => Promise<void> }> = [];
  const rpc = Object.fromEntries(
    host.harness.registrations.rpcMethods.map((method) => [
      method,
      (input: unknown) => {
        if (method !== "chat.updateSettings") return host.harness.behavior.callRpc(method, input);
        return new Promise((resolve, reject) => {
          held.push({
            input,
            release: async () => {
              await host.harness.behavior.callRpc(method, input).then(resolve, reject);
              await act(async () => {});
            },
          });
        });
      },
    ]),
  );
  return { rpc, held };
}

async function renderEditor(rpc: Record<string, (input: unknown) => Promise<unknown>>) {
  const app = await loadPluginApp(() => import("../../app"));
  const section = app.settingsSections.find((registration) => registration.id === "chat")!;
  const slot = renderSlot(section, {}, { rpc: rpc as never });
  await screen.findByRole("checkbox", { name: (name) => name.startsWith(chatSettings.leaves.codeChips.label) });
  return slot;
}

const box = (label: string) => screen.getByRole("checkbox", { name: (name) => name.startsWith(label) });
const checked = (label: string) => box(label).getAttribute("aria-checked") === "true";
const RESTYLE = chatSettings.leaves.enabled.label;
const CHIPS = chatSettings.leaves.codeChips.label;
const NOTE = "Applies when Restyle chat is on";

describe("Chat settings section", () => {
  it("keeps the second of two quick clicks while only the first save has answered", async () => {
    const host = await load();
    const { rpc, held } = holdSaves(host);
    await renderEditor(rpc);
    await act(async () => {
      fireEvent.click(box(RESTYLE));
      fireEvent.click(box(CHIPS));
    });
    expect([checked(RESTYLE), checked(CHIPS)]).toEqual([false, false]);
    expect(held).toHaveLength(2);
    await held[0]!.release();
    expect([checked(RESTYLE), checked(CHIPS)], "after the first answer").toEqual([false, false]);
    await held[1]!.release();
    expect([checked(RESTYLE), checked(CHIPS)], "after both answers").toEqual([false, false]);
  });

  it("keeps the latest of two quick clicks on one checkbox when the first answer arrives", async () => {
    const host = await load();
    const { rpc, held } = holdSaves(host);
    await renderEditor(rpc);
    await act(async () => fireEvent.click(box(CHIPS)));
    await act(async () => fireEvent.click(box(CHIPS)));
    expect(checked(CHIPS)).toBe(true);
    await held[0]!.release();
    expect(checked(CHIPS), "after the first answer").toBe(true);
    await held[1]!.release();
    expect(checked(CHIPS), "after both answers").toBe(true);
  });

  it("keeps a pending click when a re-read from another change answers first", async () => {
    const host = await load();
    const { rpc, held } = holdSaves(host);
    const slot = await renderEditor(rpc);
    await act(async () => fireEvent.click(box(CHIPS)));
    await host.harness.behavior.runCli(["chat", "disable"]);
    const signal = host.harness.inspection.realtimeSignals.filter((entry) => entry.channel === "chat:changed").at(-1)!;
    await act(async () => slot.behavior.emitRealtime(signal.channel, signal.payload));
    await waitFor(() => expect(checked(RESTYLE)).toBe(false));
    expect(checked(CHIPS), "the clicked value while its save is out").toBe(false);
    await held[0]!.release();
    expect([checked(RESTYLE), checked(CHIPS)]).toEqual([false, false]);
  });

  it("says a part applies only when the restyle is on, keeps its saved value, and ties the note to the control", async () => {
    const host = await load();
    const { rpc, held } = holdSaves(host);
    await renderEditor(rpc);
    const field = () => document.querySelector(`[data-gnx-leaf="${chatSettings.leaves.codeChips.path}"]`) as HTMLElement;
    expect(within(field()).queryByText(NOTE)).toBeNull();
    await act(async () => fireEvent.click(box(RESTYLE)));
    await held[0]!.release();
    const note = within(field()).getByText(NOTE);
    expect(checked(CHIPS)).toBe(true);
    const described = (box(CHIPS).getAttribute("aria-describedby") ?? "").split(/\s+/);
    expect(described).toContain(note.id);
    expect(within(document.querySelector(`[data-gnx-leaf="${chatSettings.leaves.enabled.path}"]`) as HTMLElement).queryByText(NOTE)).toBeNull();
  });

  it("shows a choice part as a radio group with the descriptor's choices, and saves the clicked one", async () => {
    const host = await load();
    const { rpc, held } = holdSaves(host);
    await renderEditor(rpc);
    const leaf = chatSettings.leaves.toolChips;
    const group = screen.getByRole("radiogroup", { name: leaf.label });
    const radios = within(group).getAllByRole("radio");
    expect(radios.map((radio) => radio.textContent)).toEqual(leaf.choices.map((choice) => choice.label));
    expect(radios.map((radio) => radio.getAttribute("aria-checked"))).toEqual(["true", "false", "false"]);
    await act(async () => fireEvent.click(within(group).getByRole("radio", { name: "Outlined" })));
    expect(within(group).getByRole("radio", { name: "Outlined" }).getAttribute("aria-checked"), "shown while the save is out").toBe("true");
    expect(held.map((save) => save.input)).toEqual([{ toolChips: "outline" }]);
    await held[0]!.release();
    expect(((await host.harness.behavior.callRpc("chat.get", null)) as { settings: { toolChips: string } }).settings.toolChips).toBe("outline");
    expect(within(group).getByRole("radio", { name: "Outlined" }).getAttribute("aria-checked")).toBe("true");
    // With the restyle off, the group says it waits, as a checkbox does.
    await act(async () => fireEvent.click(box(RESTYLE)));
    await held[1]!.release();
    const note = within(document.querySelector(`[data-gnx-leaf="${leaf.path}"]`) as HTMLElement).getByText(NOTE);
    expect((group.getAttribute("aria-describedby") ?? "").split(/\s+/)).toContain(note.id);
  });

  it("takes one tab stop on the checked choice, and arrow keys move, select and save", async () => {
    const host = await load();
    const { rpc, held } = holdSaves(host);
    await renderEditor(rpc);
    const leaf = chatSettings.leaves.toolChips;
    const group = screen.getByRole("radiogroup", { name: leaf.label });
    const radio = (name: string) => within(group).getByRole("radio", { name });
    const stops = () => within(group).getAllByRole("radio").map((choice) => choice.tabIndex);
    // Tab enters on the checked choice and leaves the group in one step: it is the group's only stop.
    expect(stops()).toEqual([0, -1, -1]);
    radio("Filled").focus();
    await act(async () => fireEvent.keyDown(radio("Filled"), { key: "ArrowRight" }));
    expect(document.activeElement).toBe(radio("Outlined"));
    expect(radio("Outlined").getAttribute("aria-checked")).toBe("true");
    expect(stops()).toEqual([-1, 0, -1]);
    await act(async () => fireEvent.keyDown(radio("Outlined"), { key: "ArrowDown" }));
    expect(document.activeElement).toBe(radio("Plain"));
    // Past the last choice, it wraps to the first, as native radios do.
    await act(async () => fireEvent.keyDown(radio("Plain"), { key: "ArrowRight" }));
    expect(document.activeElement).toBe(radio("Filled"));
    await act(async () => fireEvent.keyDown(radio("Filled"), { key: "ArrowLeft" }));
    expect(document.activeElement).toBe(radio("Plain"));
    await act(async () => fireEvent.keyDown(radio("Plain"), { key: "Home" }));
    expect(document.activeElement).toBe(radio("Filled"));
    await act(async () => fireEvent.keyDown(radio("Filled"), { key: "End" }));
    expect(document.activeElement).toBe(radio("Plain"));
    await act(async () => fireEvent.keyDown(radio("Plain"), { key: "ArrowUp" }));
    expect(document.activeElement).toBe(radio("Outlined"));
    // A key the group does not use is left alone.
    await act(async () => fireEvent.keyDown(radio("Outlined"), { key: "a" }));
    expect(document.activeElement).toBe(radio("Outlined"));
    expect(held.map((save) => save.input)).toEqual(
      ["outline", "plain", "surface", "plain", "surface", "plain", "outline"].map((toolChips) => ({ toolChips })),
    );
    for (const save of held.slice()) await save.release();
    expect(((await host.harness.behavior.callRpc("chat.get", null)) as { settings: { toolChips: string } }).settings.toolChips).toBe("outline");
    expect(stops()).toEqual([-1, 0, -1]);
    // Each choice shows BB's focus ring when the keyboard reaches it (utilities BB's own stylesheet ships).
    for (const choice of within(group).getAllByRole("radio")) {
      expect(choice.className.split(/\s+/)).toEqual(expect.arrayContaining(["focus-visible:outline-none", "focus-visible:ring-2", "focus-visible:ring-ring"]));
    }
  });
});
