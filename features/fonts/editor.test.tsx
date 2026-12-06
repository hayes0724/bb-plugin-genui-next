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
import { addFontBytes } from "./library";
import { fontsSettings, type FontsSnapshot } from "./model";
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

  it("answers a role changed elsewhere with Keep current, which leaves it", async () => {
    const host = await load();
    await renderEditor(host);
    // Another window's write, whose signal this view has not had.
    await call(host, "fonts.updateSettings", { mono: "Elsewhere Mono" });
    await type("mono", "Mine Mono");
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toContain("fonts.mono");
    expect(combo("mono").value).toBe("Elsewhere Mono");
    await act(async () => fireEvent.click(within(alert).getByRole("button", { name: "Keep current" })));
    expect(screen.queryByRole("alert")).toBeNull();
    expect((await stored(host)).mono).toBe("Elsewhere Mono");
  });

  it("answers a role changed elsewhere with Apply mine, which sends it again against the revision now shown", async () => {
    const host = await load();
    const { calls } = await renderEditor(host);
    await call(host, "fonts.updateSettings", { mono: "Elsewhere Mono" });
    await type("mono", "Mine Mono");
    const alert = await screen.findByRole("alert");
    await act(async () => fireEvent.click(within(alert).getByRole("button", { name: "Apply mine" })));
    await waitFor(async () => expect((await stored(host)).mono).toBe("Mine Mono"));
    const writes = calls.filter((entry) => entry.method === "fonts.updateSettings").map((entry) => entry.input as { expected: { revision: number } });
    expect(writes).toHaveLength(2);
    expect(writes[1]!.expected.revision).toBeGreaterThan(writes[0]!.expected.revision);
    await waitFor(() => expect(screen.queryByRole("alert")).toBeNull());
  });

  it("resets one role through theme.inherit, leaving the others, and offers Reset only for a role the person set", async () => {
    const host = await load();
    await call(host, "fonts.updateSettings", { sans: "Georgia", mono: "Menlo" });
    const { calls } = await renderEditor(host);
    expect(within(field("terminal")).queryByRole("button", { name: `Reset ${LABEL.terminal}` })).toBeNull();
    await act(async () => fireEvent.click(within(field("mono")).getByRole("button", { name: `Reset ${LABEL.mono}` })));
    await waitFor(() => expect(combo("mono").value).toBe(""));
    expect(await stored(host)).toMatchObject({ sans: "Georgia", mono: null });
    expect(calls.find((entry) => entry.method === "theme.inherit")?.input).toMatchObject({ paths: ["fonts.mono"], expected: { revision: expect.any(Number) } });
    expect(within(field("mono")).queryByRole("button", { name: `Reset ${LABEL.mono}` })).toBeNull();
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
