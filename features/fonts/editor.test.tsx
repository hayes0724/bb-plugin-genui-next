// @vitest-environment jsdom
// The Fonts view over the whole plugin on a fake host: each role's status,
// checked writes with Keep current and Apply mine, Reset through
// `theme.inherit`, a family the overlay could not write refused before it is
// sent, and the library's remove and add.
import { act, cleanup, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";
import { loadPluginApp, renderSlot } from "@get-bb/plugin-sdk/testing/app";
import type Database from "better-sqlite3";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import plugin from "../../server";
import { detailSection } from "../app";
import { openAppearanceStore } from "../appearance/server";
import { SETTINGS_SECTION_ID } from "../shell/app";
import { commitStep } from "../theme-sync/commit";
import { existingFaceText } from "./editor";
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
/**
 * Every RPC straight to the host; `calls` records what the view sent. While `hold.gate` is set, a call waits on it before it reaches the host.
 * `answer` replaces the host for a method (fonts.addFromUrl, whose download the fake host cannot make).
 */
async function renderEditor(host: Host, answer: Readonly<Record<string, (input: unknown) => Promise<unknown>>> = {}) {
  const calls: Array<{ method: string; input: unknown }> = [];
  const hold: { gate: Promise<void> | null } = { gate: null };
  const rpc = Object.fromEntries(
    host.harness.registrations.rpcMethods.map((method) => [
      method,
      async (input: unknown) => {
        calls.push({ method, input });
        if (hold.gate !== null) await hold.gate;
        return Object.hasOwn(answer, method) ? answer[method]!(input) : host.harness.behavior.callRpc(method, input);
      },
    ]),
  );
  await loadPluginApp(() => import("../../app"));
  const slot = renderSlot(detailSection("fonts")!, {}, { rpc: rpc as never });
  await screen.findByRole("combobox", { name: fontsSettings.leaves.mono.label });
  return { slot, calls, hold };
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

    // A CSS generic keyword is the browser's own font of that kind, not a device family.
    await call(host, "fonts.updateSettings", { terminal: "monospace" });
    cleanup();
    await renderEditor(host);
    await waitFor(() => expect(within(field("terminal")).getByText("Browser's generic family")).toBeTruthy());
    await call(host, "fonts.updateSettings", { terminal: "Nowhere Mono" });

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

  it("sends one write for Enter followed by leaving the field before the write is answered", async () => {
    const host = await load();
    const { calls, hold } = await renderEditor(host);
    let release = () => {};
    hold.gate = new Promise<void>((resolve) => (release = resolve));
    await act(async () => {
      fireEvent.change(combo("mono"), { target: { value: "Menlo" } });
      fireEvent.keyDown(combo("mono"), { key: "Enter" });
      fireEvent.blur(combo("mono"));
    });
    // The first write is still out: the field still shows its text, and the blur sent nothing.
    expect(calls.filter((entry) => entry.method === "fonts.updateSettings")).toHaveLength(1);
    expect(combo("mono").value).toBe("Menlo");
    hold.gate = null;
    await act(async () => release());
    await waitFor(async () => expect((await stored(host)).mono).toBe("Menlo"));
    expect(calls.filter((entry) => entry.method === "fonts.updateSettings")).toHaveLength(1);
  });

  it("after a refusal, typing again replaces the proposal: the notice closes, and the new text is checked against the revision it named", async () => {
    const host = await load();
    const opened = await call(host, "fonts.get");
    const { calls } = await renderEditor(host);
    await act(async () => fireEvent.change(combo("mono"), { target: { value: "Local Draft" } }));
    const remote = await call(host, "fonts.updateSettings", { mono: "Remote Family" });
    await act(async () => fireEvent.blur(combo("mono")));
    await screen.findByRole("alert");
    await act(async () => fireEvent.change(combo("mono"), { target: { value: "Second Thought" } }));
    expect(screen.queryByRole("alert")).toBeNull();
    // Escape now is Keep current: the family in use, nothing written.
    await act(async () => fireEvent.keyDown(combo("mono"), { key: "Escape" }));
    expect(combo("mono").value).toBe("Remote Family");
    // Typing again and leaving writes it, checked against the revision the notice named.
    await type("mono", "Second Thought");
    await waitFor(async () => expect((await stored(host)).mono).toBe("Second Thought"));
    const writes = calls.filter((entry) => entry.method === "fonts.updateSettings").map((entry) => entry.input as { expected: { revision: number } });
    expect(writes.map((entry) => entry.expected.revision)).toEqual([opened.revision, remote.revision]);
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

  // Apply mine after the conflict is open (design review, second finding):
  // the notice names a family and its revision as one unit, a newer snapshot
  // replaces both, and Apply mine is checked against exactly that revision, so
  // it never overwrites a family or crosses a theme switch the notice did not
  // name. Each row: Local Draft typed, First Remote written elsewhere unseen,
  // the field left, so the notice names First Remote.
  type Race = Awaited<ReturnType<typeof openRace>>;
  async function openRace() {
    const host = await load();
    const view = await renderEditor(host);
    await act(async () => fireEvent.change(combo("mono"), { target: { value: "Local Draft" } }));
    const first = await call(host, "fonts.updateSettings", { mono: "First Remote" });
    await act(async () => fireEvent.blur(combo("mono")));
    await waitFor(() => expect(alertText()).toContain("now “First Remote”. Yours: “Local Draft”."));
    const deliver = async (snapshot: FontsSnapshot) => {
      await act(async () => view.slot.behavior.emitRealtime(FONTS_CHANGED_CHANNEL, { seq: snapshot.seq, epoch: snapshot.epoch }));
    };
    const writes = () => view.calls.filter((entry) => entry.method === "fonts.updateSettings").map((entry) => entry.input as { expected: { revision: number } });
    return { host, ...view, first, deliver, writes };
  }
  const alertText = () => screen.queryByRole("alert")?.textContent ?? null;
  const button = (name: string) => within(screen.getByRole("alert")).queryByRole<HTMLButtonElement>("button", { name });
  const click = (name: string) => act(async () => fireEvent.click(button(name)!));
  const switchTheme = (host: Host) => {
    const store = openAppearanceStore(host.bb);
    const identity = "acme-themes:plugin:acme-themes:rain";
    commitStep(
      { store, signal: () => {} },
      {
        kind: "publish",
        input: {
          ...store.claim(identity),
          activation: { identity, themeId: "plugin:acme-themes:rain", supplier: { pluginId: "acme-themes", version: "1.2.0", fingerprint: "f" }, digest: "sha256:" + "a".repeat(64) },
          preset: { "background.glass": 0.5 },
        },
      },
    );
    return call(host, "fonts.get");
  };

  const INTERLEAVINGS: Array<{ name: string; play: (race: Race) => Promise<void> }> = [
    {
      name: "a second change whose signal renders before Apply: the notice names it, and Apply mine is checked against it",
      async play({ host, deliver, writes }) {
        const second = await call(host, "fonts.updateSettings", { mono: "Second Remote" });
        await deliver(second);
        await waitFor(() => expect(alertText()).toContain("now “Second Remote”. Yours: “Local Draft”."));
        expect(combo("mono").value).toBe("Local Draft");
        await click("Apply mine");
        await waitFor(async () => expect((await stored(host)).mono).toBe("Local Draft"));
        expect(writes()[1]!.expected.revision).toBe(second.revision);
        await waitFor(() => expect(alertText()).toBeNull());
      },
    },
    {
      name: "a second change not yet signalled at Apply: refused, and the notice reopens naming it",
      async play({ host, first, writes }) {
        await call(host, "fonts.updateSettings", { mono: "Second Remote" });
        await click("Apply mine");
        await waitFor(() => expect(alertText()).toContain("now “Second Remote”. Yours: “Local Draft”."));
        expect(writes()[1]!.expected.revision).toBe(first.revision);
        expect((await stored(host)).mono).toBe("Second Remote");
        expect(combo("mono").value).toBe("Local Draft");
        await click("Apply mine");
        await waitFor(async () => expect((await stored(host)).mono).toBe("Local Draft"));
      },
    },
    {
      name: "a second change, signalled, while Apply is out: the field keeps the proposal and the refusal names it",
      async play({ host, hold, deliver }) {
        let release = () => {};
        hold.gate = new Promise<void>((resolve) => (release = resolve));
        await click("Apply mine");
        expect(button("Apply mine")!.disabled).toBe(true);
        hold.gate = null;
        const second = await call(host, "fonts.updateSettings", { mono: "Second Remote" });
        await deliver(second);
        await waitFor(() => expect(screen.getByRole("button", { name: `Reset ${LABEL.mono}` })).toBeTruthy());
        expect(combo("mono").value).toBe("Local Draft");
        await act(async () => release());
        await waitFor(() => expect(alertText()).toContain("now “Second Remote”. Yours: “Local Draft”."));
        expect((await stored(host)).mono).toBe("Second Remote");
        expect(combo("mono").value).toBe("Local Draft");
      },
    },
    {
      name: "retyping while Apply is out, after a second change rendered: the field is read-only, Enter and Escape do nothing, and editing reopens with the refusal naming it",
      async play({ host, hold, deliver, writes }) {
        let release = () => {};
        hold.gate = new Promise<void>((resolve) => (release = resolve));
        await click("Apply mine");
        hold.gate = null;
        const second = await call(host, "fonts.updateSettings", { mono: "Second Remote" });
        await deliver(second);
        await waitFor(() => expect(screen.getByRole("button", { name: `Reset ${LABEL.mono}` })).toBeTruthy());
        // Every settings control waits for the answer, not only this field.
        expect([combo("mono").readOnly, combo("sans").readOnly, (screen.getByRole("checkbox") as HTMLButtonElement).disabled]).toEqual([true, true, true]);
        expect(within(field("mono")).getByRole<HTMLButtonElement>("button", { name: `Reset ${LABEL.mono}` }).disabled).toBe(true);
        await act(async () => {
          fireEvent.change(combo("mono"), { target: { value: "Revised Draft" } });
          fireEvent.keyDown(combo("mono"), { key: "Enter" });
          fireEvent.keyDown(combo("mono"), { key: "Escape" });
          fireEvent.blur(combo("mono"));
        });
        expect(combo("mono").value).toBe("Local Draft");
        expect(writes()).toHaveLength(2);
        await act(async () => release());
        await waitFor(() => expect(alertText()).toContain("now “Second Remote”. Yours: “Local Draft”."));
        expect([writes().length, (await stored(host)).mono, combo("mono").readOnly]).toEqual([2, "Second Remote", false]);
        // Editing again now is checked against the revision the notice names.
        await type("mono", "Revised Draft", "Enter");
        await waitFor(async () => expect((await stored(host)).mono).toBe("Revised Draft"));
        expect(writes()[2]!.expected.revision).toBe(second.revision);
      },
    },
    {
      name: "a second change, signalled, then Keep current: the field shows the newest family, and nothing is written",
      async play({ host, deliver, writes }) {
        const second = await call(host, "fonts.updateSettings", { mono: "Second Remote" });
        await deliver(second);
        await waitFor(() => expect(alertText()).toContain("now “Second Remote”."));
        await click("Keep current");
        expect(alertText()).toBeNull();
        expect(combo("mono").value).toBe("Second Remote");
        expect(writes()).toHaveLength(1);
        expect((await stored(host)).mono).toBe("Second Remote");
      },
    },
    {
      name: "another role changing: the notice still names this role's family, and Apply mine writes this role alone",
      async play({ host, deliver, writes }) {
        const other = await call(host, "fonts.updateSettings", { sans: "Other Sans" });
        await deliver(other);
        await waitFor(() => expect(combo("sans").value).toBe("Other Sans"));
        expect(alertText()).toContain(`${LABEL.mono} changed elsewhere: now “First Remote”. Yours: “Local Draft”.`);
        await click("Apply mine");
        await waitFor(async () => expect(await stored(host)).toMatchObject({ mono: "Local Draft", sans: "Other Sans" }));
        expect(writes()[1]!.expected.revision).toBe(other.revision);
      },
    },
    {
      name: "the theme changing, signalled: the notice says so and offers only Keep current",
      async play({ host, deliver, writes }) {
        await deliver(await switchTheme(host));
        await waitFor(() => expect(alertText()).toContain("The theme changed since you began"));
        expect(button("Apply mine")).toBeNull();
        expect(combo("mono").value).toBe("Local Draft");
        await click("Keep current");
        expect(combo("mono").value).toBe("First Remote");
        expect(writes()).toHaveLength(1);
        expect((await stored(host)).mono).toBe("First Remote");
      },
    },
    {
      name: "the theme changing unseen: Apply mine is refused and the notice reopens saying so",
      async play({ host, writes }) {
        await switchTheme(host);
        await click("Apply mine");
        await waitFor(() => expect(alertText()).toContain("The theme changed since you began"));
        expect(button("Apply mine")).toBeNull();
        expect(writes()).toHaveLength(2);
        expect((await stored(host)).mono).toBe("First Remote");
      },
    },
  ];
  it.each(INTERLEAVINGS)("after a conflict: $name", async ({ play }) => {
    await play(await openRace());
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
    await screen.findByText("No fonts yet. Add one below.");
    expect((await call(host, "fonts.get")).library).toEqual([]);
  });

  it("shows a failed remove in the library, beside a pending conflict, neither replacing the other", async () => {
    const host = await load();
    const db = host.bb.storage.database() as unknown as Database.Database;
    addFontBytes(db, { family: "Inter", weight: 400, style: "normal", bytes: woff2(900, 9), source: "url", sourceUrl: null });
    const { calls, hold } = await renderEditor(host);
    await act(async () => fireEvent.change(combo("mono"), { target: { value: "Local Draft" } }));
    await call(host, "fonts.updateSettings", { mono: "Remote Family" });
    await act(async () => fireEvent.blur(combo("mono")));
    const notice = await screen.findByRole("alert");
    let release = () => {};
    hold.gate = new Promise<void>((resolve) => (release = resolve));
    await act(async () => fireEvent.click(within(notice).getByRole("button", { name: "Apply mine" })));
    hold.gate = null;
    // The face is removed elsewhere, so this remove is refused while Apply mine is out.
    const face = (await call(host, "fonts.get")).library[0]!;
    await call(host, "fonts.remove", { id: face.id });
    await act(async () => fireEvent.click(within(screen.getByRole("list", { name: "Font library" })).getByRole("button", { name: "Remove Inter 400 normal" })));
    const library = screen.getByRole("region", { name: "Library" });
    await waitFor(() => expect(within(library).getByRole("alert").textContent).not.toBe(""));
    expect(notice.textContent).toContain("Yours: “Local Draft”.");
    await act(async () => release());
    await waitFor(async () => expect((await stored(host)).mono).toBe("Local Draft"));
    expect(within(library).getByRole("alert").textContent).not.toBe("");
    expect(calls.filter((entry) => entry.method === "fonts.remove")).toHaveLength(1);
  });

  describe("adding a font file", () => {
    const FONT = woff2(1400, 41);
    const fileOf = (name: string, bytes: Uint8Array, size?: number) => {
      const file = new File([new Uint8Array(bytes)], name, { type: "font/woff2" });
      if (size !== undefined) Object.defineProperty(file, "size", { value: size });
      return file;
    };
    const form = () => screen.getByRole("form", { name: "Add a font" });
    const pick = (file: File) => act(async () => fireEvent.change(within(form()).getByLabelText("Choose a font file"), { target: { files: [file] } }));
    const familyInput = () => within(form()).getByLabelText<HTMLInputElement>("Family");
    const submit = () => act(async () => fireEvent.submit(form()));

    it("starts on File, fills the family from the file name, and adds the file's exact bytes to the library", async () => {
      const host = await load();
      const { calls } = await renderEditor(host);
      expect(within(form()).getByRole("radio", { name: "File" }).getAttribute("aria-checked")).toBe("true");
      await pick(fileOf("Inter-Regular.woff2", FONT));
      expect(familyInput().value).toBe("Inter");
      expect(within(form()).getByText("Inter-Regular.woff2 · 2 KB")).toBeTruthy();
      await submit();
      await within(form()).findByText("Added Inter.");
      const sent = calls.find((entry) => entry.method === "fonts.addFromFile")?.input as { base64: string; family: string; weight: string; style: string };
      expect(Buffer.from(sent.base64, "base64").equals(Buffer.from(FONT))).toBe(true);
      expect(sent).toMatchObject({ family: "Inter", weight: "400", style: "normal" });
      expect((await call(host, "fonts.get")).library.map((face) => [face.family, face.sourceUrl])).toEqual([["Inter", null]]);
      expect(within(screen.getByRole("list", { name: "Font library" })).getByText("Inter")).toBeTruthy();
      // The form is ready for the next file.
      expect(within(form()).getByText("WOFF2, WOFF, TTF or OTF, up to 8 MB, or drop it here")).toBeTruthy();
    });

    it("keeps a family the person typed when another file is chosen, and refills one it filled", async () => {
      await renderEditor(await load());
      await pick(fileOf("Inter-Regular.woff2", FONT));
      await pick(fileOf("Lora_Italic.ttf", FONT));
      expect(familyInput().value).toBe("Lora");
      await act(async () => fireEvent.change(familyInput(), { target: { value: "My Lora" } }));
      await pick(fileOf("Inter-Bold.woff2", FONT));
      expect(familyInput().value).toBe("My Lora");
    });

    it("still refills a family it filled in after an add, and keeps one the person typed after an add", async () => {
      await renderEditor(await load());
      await pick(fileOf("Inter-Regular.woff2", FONT));
      await submit();
      await within(form()).findByText("Added Inter.");
      await pick(fileOf("Lora-Regular.woff2", woff2(1400, 42)));
      expect(familyInput().value).toBe("Lora");
      await act(async () => fireEvent.change(familyInput(), { target: { value: "My Lora" } }));
      await submit();
      await within(form()).findByText("Added My Lora.");
      await pick(fileOf("Mono-Regular.woff2", woff2(1400, 43)));
      expect(familyInput().value).toBe("My Lora");
    });

    it("holds the form while an add is out, either way, so nothing chosen or typed meanwhile is lost to its answer", async () => {
      const host = await load();
      const { hold } = await renderEditor(host);
      const radio = (name: string) => within(form()).getByRole<HTMLButtonElement>("radio", { name });
      const held = () => [radio("File"), radio("URL"), familyInput(), within(form()).getByRole("button", { name: /Add font|Adding/ })].map((element) => element.matches(":disabled"));

      // A file add out: the source cannot switch to URL, and nothing can be typed.
      let release = () => {};
      hold.gate = new Promise<void>((resolve) => (release = resolve));
      await pick(fileOf("Inter-Regular.woff2", FONT));
      await submit();
      expect(held()).toEqual([true, true, true, true]);
      await act(async () => fireEvent.click(radio("URL")));
      expect(radio("File").getAttribute("aria-checked")).toBe("true");
      hold.gate = null;
      await act(async () => release());
      await within(form()).findByText("Added Inter.");
      expect(held()).toEqual([false, false, false, false]);

      // A URL add out: the source cannot switch to File; the URL typed stays when it is refused.
      await act(async () => fireEvent.click(radio("URL")));
      await act(async () => fireEvent.change(within(form()).getByLabelText(/Font file URL/), { target: { value: "https://fonts.example/next.woff2" } }));
      hold.gate = new Promise<void>((resolve) => (release = resolve));
      await submit();
      expect(held()).toEqual([true, true, true, true]);
      await act(async () => fireEvent.click(radio("File")));
      expect(radio("URL").getAttribute("aria-checked")).toBe("true");
      hold.gate = null;
      await act(async () => release());
      await within(form()).findByRole("alert");
      expect(within(form()).getByLabelText<HTMLInputElement>(/Font file URL/).value).toBe("https://fonts.example/next.woff2");
      expect(held()).toEqual([false, false, false, false]);
    });

    it("keeps a URL typed before switching to File when the file is added", async () => {
      await renderEditor(await load());
      const radio = (name: string) => within(form()).getByRole("radio", { name });
      await act(async () => fireEvent.click(radio("URL")));
      await act(async () => fireEvent.change(within(form()).getByLabelText(/Font file URL/), { target: { value: "https://fonts.example/kept.woff2" } }));
      await act(async () => fireEvent.click(radio("File")));
      await pick(fileOf("Inter-Regular.woff2", FONT));
      await submit();
      await within(form()).findByText("Added Inter.");
      await act(async () => fireEvent.click(radio("URL")));
      expect(within(form()).getByLabelText<HTMLInputElement>(/Font file URL/).value).toBe("https://fonts.example/kept.woff2");
    });

    it("refuses a file past 8 MB before reading or sending it, and asks for a file when none is chosen", async () => {
      const { calls } = await renderEditor(await load());
      await act(async () => fireEvent.change(familyInput(), { target: { value: "Big" } }));
      await submit();
      expect(within(form()).getByRole("alert").textContent).toBe("Choose a font file first.");
      await pick(fileOf("Huge.woff2", FONT, 8 * 1024 * 1024 + 1));
      expect(within(form()).getByRole("alert").textContent).toBe("Huge.woff2 is larger than the 8 MB limit.");
      await submit();
      expect(calls.some((entry) => entry.method === "fonts.addFromFile")).toBe(false);
    });

    it("shows the library's refusal of a file that is not a font, adding nothing", async () => {
      const host = await load();
      await renderEditor(host);
      await pick(fileOf("notes.woff2", new TextEncoder().encode("not a font")));
      await submit();
      const alert = await within(form()).findByRole("alert");
      expect(alert.textContent).toContain("isn't a supported font");
      expect((await call(host, "fonts.get")).library).toEqual([]);
    });

    describe("a face already in the library", () => {
      /** jsdom has no scrollIntoView: each call is recorded against the element it was called on. */
      const scrolled: Element[] = [];
      beforeEach(() => {
        scrolled.length = 0;
        Element.prototype.scrollIntoView = function scrollIntoView(this: Element) {
          scrolled.push(this);
        };
      });
      afterEach(() => {
        delete (Element.prototype as { scrollIntoView?: unknown }).scrollIntoView;
      });

      /** The library with Inter (from a theme install, as a promotion leaves it), Lora and Arvo, the editor open. */
      async function seeded(answer: Parameters<typeof renderEditor>[1] = {}) {
        const host = await load();
        const db = host.bb.storage.database() as unknown as Database.Database;
        // Added (and listed) first, so the highlighted row is found by the face's id, not by its place.
        addFontBytes(db, { family: "Arvo", weight: 400, style: "normal", bytes: woff2(1400, 46), source: "url", sourceUrl: null });
        addFontBytes(db, { family: "Inter", weight: "100 900", style: "normal", bytes: Buffer.from(FONT), source: "url", sourceUrl: null, origin: "genui-theme-default" });
        addFontBytes(db, { family: "Lora", weight: 400, style: "italic", bytes: woff2(1400, 44), source: "url", sourceUrl: null });
        const before = await call(host, "fonts.get");
        const rendered = await renderEditor(host, answer);
        return { host, before, ...rendered };
      }
      const row = (label: string) => within(screen.getByRole("list", { name: "Font library" })).getByRole("button", { name: `Remove ${label}` }).closest("li")!;
      const highlighted = () => [...screen.getByRole("list", { name: "Font library" }).querySelectorAll("li")].filter((li) => li.hasAttribute("data-gnx-face-existing"));
      async function addDuplicate() {
        await pick(fileOf("Inter-Variable.woff2", FONT));
        await act(async () => fireEvent.change(within(form()).getByLabelText("Weight"), { target: { value: "100 900" } }));
        await submit();
      }

      it("names the face as the Designer set it: family, then weight (a range with an en dash) and style in parentheses, no full stop", () => {
        const face = (weight: string, style: "normal" | "italic") => ({ family: "Inter", weight, style });
        expect(existingFaceText(face("100 900", "normal"))).toBe("Inter (100–900, normal) is already available");
        expect(existingFaceText(face("400", "italic"))).toBe("Inter (400, italic) is already available");
      });

      it("says so in a polite status, not an alert, and adds nothing", async () => {
        const { host, before } = await seeded();
        await addDuplicate();
        const status = await within(form()).findByText("Inter (100–900, normal) is already available");
        expect(status.getAttribute("role")).toBe("status");
        expect(status.getAttribute("data-gnx-add-outcome")).toBe("exists");
        expect(status.className).toContain("text-muted-foreground");
        expect(status.className).not.toContain("text-destructive");
        expect(screen.queryAllByRole("alert")).toEqual([]);
        expect((await call(host, "fonts.get")).library).toEqual(before.library);
      });

      it("clears the form as after an add: the file goes, the family stays", async () => {
        await seeded();
        await addDuplicate();
        await within(form()).findByText("Inter (100–900, normal) is already available");
        expect(within(form()).getByText("WOFF2, WOFF, TTF or OTF, up to 8 MB, or drop it here")).toBeTruthy();
        expect(within(form()).getByRole("button", { name: "Choose a font file" })).toBeTruthy();
        expect(familyInput().value).toBe("Inter");
      });

      it("scrolls to the existing face's row and highlights it, and only it", async () => {
        await seeded();
        await addDuplicate();
        await within(form()).findByText("Inter (100–900, normal) is already available");
        const inter = row("Inter 100 900 normal");
        await waitFor(() => expect(highlighted()).toEqual([inter]));
        expect(scrolled).toEqual([inter]);
        expect(row("Lora 400 italic").hasAttribute("data-gnx-face-existing")).toBe(false);
        expect(row("Arvo 400 normal").hasAttribute("data-gnx-face-existing")).toBe(false);
      });

      it("scrolls to the row again when the same face is added again", async () => {
        await seeded();
        await addDuplicate();
        await within(form()).findByText("Inter (100–900, normal) is already available");
        await waitFor(() => expect(scrolled).toHaveLength(1));
        await addDuplicate();
        await waitFor(() => expect(scrolled).toHaveLength(2));
        expect(scrolled).toEqual([row("Inter 100 900 normal"), row("Inter 100 900 normal")]);
      });

      it("drops the highlight when the next add is sent, and when a face is removed", async () => {
        await seeded();
        await addDuplicate();
        await waitFor(() => expect(highlighted()).toHaveLength(1));
        await pick(fileOf("Mono-Regular.woff2", woff2(1400, 45)));
        await submit();
        await within(form()).findByText("Added Mono.");
        expect(highlighted()).toEqual([]);
        expect(within(form()).getByRole("status").getAttribute("data-gnx-add-outcome")).toBe("added");

        await addDuplicate();
        await waitFor(() => expect(highlighted()).toHaveLength(1));
        await act(async () => fireEvent.click(within(row("Lora 400 italic")).getByRole("button", { name: "Remove Lora 400 italic" })));
        await waitFor(() => expect(screen.queryByRole("button", { name: "Remove Lora 400 italic" })).toBeNull());
        expect(highlighted()).toEqual([]);
      });

      it("clears the URL when the face is added by URL, with the same status and row, and sends only fonts.addFromUrl", async () => {
        // The server's answer to a URL whose face is already there: the snapshot, outcome exists, and the face found.
        const { host, before, calls } = await seeded({
          "fonts.addFromUrl": async () => {
            const snapshot = await call(host, "fonts.get");
            return { ...snapshot, outcome: "exists", face: snapshot.library.find((face) => face.family === "Inter")! };
          },
        });
        await act(async () => fireEvent.click(within(form()).getByRole("radio", { name: "URL" })));
        await act(async () => {
          fireEvent.change(within(form()).getByLabelText(/Font file URL/), { target: { value: "https://fonts.example/Inter.woff2" } });
          fireEvent.change(familyInput(), { target: { value: "Inter" } });
          fireEvent.change(within(form()).getByLabelText("Weight"), { target: { value: "100 900" } });
        });
        await submit();
        const status = await within(form()).findByText("Inter (100–900, normal) is already available");
        expect([status.getAttribute("role"), status.getAttribute("data-gnx-add-outcome")]).toEqual(["status", "exists"]);
        expect(within(form()).getByLabelText<HTMLInputElement>(/Font file URL/).value).toBe("");
        expect(familyInput().value).toBe("Inter");
        expect(screen.queryAllByRole("alert")).toEqual([]);
        await waitFor(() => expect(highlighted()).toEqual([row("Inter 100 900 normal")]));
        expect(calls.map((entry) => entry.method).filter((method) => method !== "fonts.get")).toEqual(["fonts.addFromUrl"]);
        expect(await stored(host)).toEqual(before.settings);
      });

      it("assigns the face to no role: the add form is not a role's own control", async () => {
        const { host, before, calls } = await seeded();
        await addDuplicate();
        await within(form()).findByText("Inter (100–900, normal) is already available");
        expect(calls.map((entry) => entry.method).filter((method) => method !== "fonts.get")).toEqual(["fonts.addFromFile"]);
        expect(await stored(host)).toEqual(before.settings);
      });
    });

    it("takes a file dropped on the chooser", async () => {
      await renderEditor(await load());
      const zone = within(form()).getByRole("button", { name: "Choose a font file" }).parentElement!;
      await act(async () => fireEvent.drop(zone, { dataTransfer: { files: [fileOf("Mono-Regular.otf", FONT)] } }));
      expect(familyInput().value).toBe("Mono");
    });
  });

  it("shows the library's refusal when a font cannot be added", async () => {
    const host = await load();
    await renderEditor(host);
    const form = screen.getByRole("form", { name: "Add a font" });
    await act(async () => fireEvent.click(within(form).getByRole("radio", { name: "URL" })));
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
