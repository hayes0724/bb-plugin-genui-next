// @vitest-environment jsdom
// The Fonts view over the whole plugin on a fake host: each role's status,
// checked writes with Keep current and Apply mine, Reset through
// `theme.inherit`, a family the overlay could not write refused before it is
// sent, and the library's remove and add.
import { act, cleanup, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";
import { loadPluginApp, renderSlot } from "@get-bb/plugin-sdk/testing/app";
import type Database from "better-sqlite3";
import { afterEach, describe, expect, it, vi } from "vitest";
import plugin from "../../server";
import { detailSection } from "../app";
import { SETTINGS_SECTION_ID } from "../shell/app";
import { addFontBytes } from "./library";
import { FONTS_CHANGED_CHANNEL, fontsSettings, type FontsSnapshot } from "./model";
import { woff2 } from "./test-helpers";

const presence = vi.hoisted(() => ({ present: new Set<string>() as Set<string> | null }));
vi.mock("./presence", () => ({
  familyPresent: (family: string) => (presence.present === null ? null : presence.present.has(family)),
}));

type Host = ReturnType<typeof createFakePluginHost>;
const hosts: Host[] = [];
afterEach(async () => {
  cleanup();
  presence.present = new Set();
  await Promise.all(hosts.splice(0).map((host) => host.harness.lifecycle.dispose()));
});

async function load(): Promise<Host> {
  const host = createFakePluginHost({ pluginId: "genui-next" });
  hosts.push(host);
  await plugin(host.bb);
  return host;
}

const call = <T = FontsSnapshot>(host: Host, method: string, input: unknown = null) => host.harness.behavior.callRpc(method, input) as Promise<T>;
const stored = async (host: Host) => (await call(host, "fonts.get")).settings;

/** Every RPC straight to the host; `calls` records what the view sent. */
async function renderEditor(host: Host) {
  const calls: Array<{ method: string; input: unknown }> = [];
  const rpc = Object.fromEntries(
    host.harness.registrations.rpcMethods.map((method) => [
      method,
      (input: unknown) => {
        calls.push({ method, input });
        return host.harness.behavior.callRpc(method, input);
      },
    ]),
  );
  await loadPluginApp(() => import("../../app"));
  const slot = renderSlot(detailSection("fonts")!, {}, { rpc: rpc as never });
  await screen.findByRole("combobox", { name: fontsSettings.leaves.mono.label });
  return { slot, calls };
}

const LABEL = { sans: fontsSettings.leaves.sans.label, mono: fontsSettings.leaves.mono.label, terminal: fontsSettings.leaves.terminal.label };
const field = (role: keyof typeof LABEL) => document.querySelector<HTMLElement>(`[data-gnx-leaf="fonts.${role}"]`)!;
const combo = (role: keyof typeof LABEL) => screen.getByRole<HTMLInputElement>("combobox", { name: LABEL[role] });

async function type(role: keyof typeof LABEL, text: string, finish: "blur" | "Enter" = "blur") {
  await act(async () => {
    fireEvent.change(combo(role), { target: { value: text } });
    if (finish === "blur") fireEvent.blur(combo(role));
    else fireEvent.keyDown(combo(role), { key: "Enter" });
  });
}

describe("the Fonts view", () => {
  it("shows each role's status: BB's, a device font, a font this device lacks, and a library file", async () => {
    const host = await load();
    addFontBytes(host.bb.storage.database() as unknown as Database.Database, {
      family: "Inter",
      weight: 400,
      style: "normal",
      bytes: woff2(900, 3),
      source: "url",
      sourceUrl: null,
    });
    presence.present = new Set(["Menlo"]);
    await call(host, "fonts.updateSettings", { sans: "Inter", mono: "Menlo", terminal: "Nowhere Mono" });
    await renderEditor(host);
    await waitFor(() => expect(within(field("mono")).getByText("System font")).toBeTruthy());
    // jsdom has no document.fonts, so a library role cannot say whether its file loaded.
    expect(within(field("sans")).getByText("Library file")).toBeTruthy();
    expect(within(field("terminal")).getByText("Not on this device, using BB default")).toBeTruthy();

    // Where presence cannot be measured, the view does not claim the font is there.
    presence.present = null;
    cleanup();
    await renderEditor(host);
    await waitFor(() => expect(within(field("mono")).getByText("Device font availability unknown")).toBeTruthy());
    expect(within(field("terminal")).getByText("Device font availability unknown")).toBeTruthy();

    await call(host, "fonts.updateSettings", { enabled: false });
    cleanup();
    await renderEditor(host);
    await waitFor(() => expect(within(field("mono")).getByText("Off: BB default shows")).toBeTruthy());
  });

  it("commits on Enter, puts the text back on Escape, and writes null for an empty field", async () => {
    const host = await load();
    await renderEditor(host);
    await type("mono", "Menlo", "Enter");
    await waitFor(async () => expect((await stored(host)).mono).toBe("Menlo"));

    await act(async () => {
      fireEvent.change(combo("mono"), { target: { value: "Something Else" } });
      fireEvent.keyDown(combo("mono"), { key: "Escape" });
    });
    expect(combo("mono").value).toBe("Menlo");

    await type("mono", "");
    await waitFor(async () => expect((await stored(host)).mono).toBeNull());
  });

  it("refuses a family the overlay could not write, before sending it", async () => {
    const host = await load();
    const { calls } = await renderEditor(host);
    await type("sans", "Evil}");
    expect(within(field("sans")).getByRole("alert").textContent).not.toBe("");
    expect(calls.some((entry) => entry.method === "fonts.updateSettings")).toBe(false);
    expect((await stored(host)).sans).toBeNull();
  });

  // A role changed elsewhere while the person types (design review): the write
  // is checked against the revision on screen when typing began, whether or
  // not the other change's signal has rendered by the time they leave the
  // field, so it is refused rather than overwriting. The field keeps the
  // proposal until Keep current (the family in use) or Apply mine.
  const RACES = (["Enter", "blur"] as const).flatMap((finish) =>
    ([true, false] as const).flatMap((signalled) => (["Keep current", "Apply mine"] as const).map((choice) => ({ finish, signalled, choice }))),
  );
  it.each(RACES)("refuses a role changed elsewhere while typing ($finish, signal rendered: $signalled), then $choice", async ({ finish, signalled, choice }) => {
    const host = await load();
    const opened = await call(host, "fonts.get");
    const { slot, calls } = await renderEditor(host);
    await act(async () => fireEvent.change(combo("mono"), { target: { value: "Local Draft" } }));

    const remote = await call(host, "fonts.updateSettings", { mono: "Remote Family" });
    if (signalled) {
      await slot.behavior.emitRealtime(FONTS_CHANGED_CHANNEL, { seq: remote.seq, epoch: remote.epoch });
      // The newer revision is on screen (its Reset), and the typing is kept.
      await within(field("mono")).findByRole("button", { name: `Reset ${LABEL.mono}` });
      expect(combo("mono").value).toBe("Local Draft");
    }

    await act(async () => {
      if (finish === "blur") fireEvent.blur(combo("mono"));
      else fireEvent.keyDown(combo("mono"), { key: "Enter" });
    });
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toContain(`${LABEL.mono} changed elsewhere: now “Remote Family”. Yours: “Local Draft”.`);
    const writes = () => calls.filter((entry) => entry.method === "fonts.updateSettings").map((entry) => entry.input as { mono: string; expected: { revision: number } });
    expect(writes()).toEqual([{ mono: "Local Draft", expected: { epoch: opened.epoch, revision: opened.revision } }]);
    expect((await stored(host)).mono).toBe("Remote Family");
    expect(combo("mono").value).toBe("Local Draft");

    await act(async () => fireEvent.click(within(alert).getByRole("button", { name: choice })));
    const kept = choice === "Keep current" ? "Remote Family" : "Local Draft";
    await waitFor(() => expect(combo("mono").value).toBe(kept));
    await waitFor(async () => expect((await stored(host)).mono).toBe(kept));
    expect(screen.queryByRole("alert")).toBeNull();
    if (choice === "Keep current") {
      expect(writes()).toHaveLength(1);
      expect(document.activeElement).toBe(combo("mono"));
    } else {
      expect(writes()).toHaveLength(2);
      expect(writes()[1]!.expected.revision).toBe(remote.revision);
    }
  });

  it("resets one role through theme.inherit, leaving the others, and offers Reset only for a role the person set", async () => {
    const host = await load();
    await call(host, "fonts.updateSettings", { sans: "Georgia", mono: "Menlo" });
    const { calls } = await renderEditor(host);
    // The family input is the field's first control, so the settings area's Edit lands on it.
    expect(field("mono").querySelector("input, button")).toBe(combo("mono"));
    expect(within(field("terminal")).queryByRole("button", { name: `Reset ${LABEL.terminal}` })).toBeNull();
    await act(async () => fireEvent.click(within(field("mono")).getByRole("button", { name: `Reset ${LABEL.mono}` })));
    await waitFor(() => expect(combo("mono").value).toBe(""));
    expect(await stored(host)).toMatchObject({ sans: "Georgia", mono: null });
    expect(calls.find((entry) => entry.method === "theme.inherit")?.input).toMatchObject({ paths: ["fonts.mono"], expected: { revision: expect.any(Number) } });
    expect(within(field("mono")).queryByRole("button", { name: `Reset ${LABEL.mono}` })).toBeNull();
  });

  it("Theme's Edit for an overridden role lands on its family input, and Enter there neither resets nor writes", async () => {
    const host = await load();
    await call(host, "fonts.updateSettings", { mono: "Menlo" });
    const calls: string[] = [];
    const rpc = Object.fromEntries(
      host.harness.registrations.rpcMethods.map((method) => [
        method,
        (input: unknown) => {
          calls.push(method);
          return host.harness.behavior.callRpc(method, input);
        },
      ]),
    );
    const app = await loadPluginApp(() => import("../../app"));
    const section = app.settingsSections.find((registration) => registration.id === SETTINGS_SECTION_ID)!;
    renderSlot(section, {}, { rpc: rpc as never, pluginId: "genui-next", sdk: { theme: { catalog: async () => ({ plugins: [] }) } } as never });
    await screen.findByRole("combobox", { name: "Show" });
    fireEvent.click(await screen.findByRole("button", { name: `Edit ${LABEL.mono} in Fonts` }));
    await waitFor(() => expect(document.activeElement).toBe(combo("mono")));
    // Reset is there, after the input.
    expect(within(field("mono")).getByRole("button", { name: `Reset ${LABEL.mono}` })).toBeTruthy();

    calls.length = 0;
    await act(async () => fireEvent.keyDown(document.activeElement!, { key: "Enter" }));
    await act(async () => fireEvent.blur(document.activeElement!));
    expect(calls.filter((method) => method === "theme.inherit" || method === "fonts.updateSettings")).toEqual([]);
    expect((await stored(host)).mono).toBe("Menlo");
    expect(combo("mono").value).toBe("Menlo");
  });

  it("lists the library and removes a face from it", async () => {
    const host = await load();
    const db = host.bb.storage.database() as unknown as Database.Database;
    addFontBytes(db, { family: "Inter", weight: "100 900", style: "normal", bytes: woff2(2048, 5), source: "url", sourceUrl: null });
    await renderEditor(host);
    const list = screen.getByRole("list", { name: "Font library" });
    expect(within(list).getByText("100 900 normal · WOFF2 · 2 KB · Yours")).toBeTruthy();
    await act(async () => fireEvent.click(within(list).getByRole("button", { name: "Remove Inter 100 900 normal" })));
    await screen.findByText("No fonts yet. Add one by URL below.");
    expect((await call(host, "fonts.get")).library).toEqual([]);
  });

  it("shows the library's refusal when a font cannot be added", async () => {
    const host = await load();
    await renderEditor(host);
    const form = screen.getByRole("form", { name: "Add a font" });
    await act(async () => {
      fireEvent.change(within(form).getByLabelText(/Font file URL/), { target: { value: "ftp://example.com/a.woff2" } });
      fireEvent.change(within(form).getByLabelText("Family"), { target: { value: "Inter" } });
      fireEvent.submit(form);
    });
    const alert = await within(form).findByRole("alert");
    expect(alert.textContent).not.toBe("");
    expect((await call(host, "fonts.get")).library).toEqual([]);
  });
});
