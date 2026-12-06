// @vitest-environment jsdom
// The Theme view over the whole plugin on a fake host: the real store is
// brought to each state (plain, applying, edited, fallback) and the view reads
// it through theme.status. Resets are checked writes against the revision on
// screen; a refused or failed one rolls back and keeps focus where it was.
import { act, cleanup, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";
import { renderSlot } from "@get-bb/plugin-sdk/testing/app";
import { afterEach, describe, expect, it } from "vitest";
import plugin from "../../server";
import { APPEARANCE_CHANGED_CHANNEL } from "../appearance/model";
import { openAppearanceStore } from "../appearance/server";
import { signalAll } from "../appearance/signal";
import type { AppearanceStore } from "../appearance/store";
import { commitStep } from "../theme-sync/commit";
import type { ThemeStatus } from "../theme-sync/model";
import { formatTime } from "./rows";
import { ThemeView } from "./view";

type Host = ReturnType<typeof createFakePluginHost>;
type Handlers = Record<string, (input: unknown) => Promise<unknown>>;
const hosts: Host[] = [];
afterEach(async () => {
  cleanup();
  await Promise.all(hosts.splice(0).map((host) => host.harness.lifecycle.dispose()));
});

const RAIN = "acme-themes:plugin:acme-themes:rain";
const DUSK = "acme-themes:plugin:acme-themes:dusk";
const SUPPLIER = { pluginId: "acme-themes", version: "1.2.0", fingerprint: "1.2.0|t1" };

interface World {
  host: Host;
  store: AppearanceStore;
  rpc: Handlers;
  calls: Array<{ method: string; input: unknown }>;
  publish(identity: string, preset: Record<string, unknown>): void;
  edit(set: Record<string, unknown>): void;
  status(): Promise<ThemeStatus>;
}

async function load(): Promise<World> {
  const host = createFakePluginHost({ pluginId: "genui-next" });
  hosts.push(host);
  await plugin(host.bb);
  const store = openAppearanceStore(host.bb);
  const calls: World["calls"] = [];
  const rpc: Handlers = Object.fromEntries(
    host.harness.registrations.rpcMethods.map((method) => [
      method,
      (input: unknown) => {
        calls.push({ method, input });
        return host.harness.behavior.callRpc(method, input);
      },
    ]),
  );
  return {
    host,
    store,
    rpc,
    calls,
    publish(identity, preset) {
      const claim = store.claim(identity);
      const themeId = identity.slice(identity.indexOf(":") + 1);
      const outcome = commitStep(
        { store, signal: (view) => signalAll(host.bb, view) },
        { kind: "publish", input: { ...claim, activation: { identity, themeId, supplier: SUPPLIER, digest: "sha256:" + "a".repeat(64) }, preset } },
      );
      expect(outcome).toMatchObject({ ok: true });
    },
    edit(set) {
      store.transact((tx) => tx.write({ expected: null, set, cause: "edit" }));
    },
    status: () => host.harness.behavior.callRpc("theme.status", null) as Promise<ThemeStatus>,
  };
}

const CATALOG = {
  active: { themeId: "plugin:acme-themes:rain", customCss: null, faviconColor: "default", resolvedCodeTheme: { dark: "d", light: "l", files: {} } },
  custom: [],
  dir: "/themes",
  plugins: [
    { id: "plugin:acme-themes:rain", name: "Rain", pluginId: "acme-themes", description: null },
    { id: "plugin:acme-themes:dusk", name: "Dusk", pluginId: "acme-themes", description: null },
  ],
};

async function render(w: World, rpc: Handlers = w.rpc) {
  const slot = renderSlot({ component: ThemeView }, {}, { rpc: rpc as never, sdk: { theme: { catalog: async () => CATALOG } } as never });
  await screen.findByRole("combobox", { name: "Show" });
  await waitFor(() => expect(document.querySelector("[data-gnx-row]")).not.toBeNull());
  return slot;
}

const rowOf = (path: string) => {
  const row = document.querySelector<HTMLElement>(`[data-gnx-row="${path}"]`);
  if (row === null) throw new Error(`no row ${path}`);
  return row;
};
/** Each cell's value, without the label a narrow panel shows beside it. */
const cells = (path: string) =>
  within(rowOf(path))
    .getAllByRole("cell")
    .map((cell) => (cell.querySelector("[data-gnx-value]") ?? cell).textContent?.trim());
const inherits = (w: World) => w.calls.filter((call) => call.method === "theme.inherit").map((call) => call.input);

/** Rain applied with glass 50% and code chips off, then glass edited to 20% and fit to contain. */
async function edited(): Promise<World> {
  const w = await load();
  w.publish(RAIN, { "background.glass": 0.5, "chat.codeChips": false });
  w.edit({ "background.glass": 0.2, "background.fit": "contain" });
  return w;
}

describe("Theme view: the four states", () => {
  it("plain: colours from BB with no preset; a personal setting resets to its default", async () => {
    const w = await load();
    w.edit({ "background.glass": 0.3 });
    await render(w);
    expect(screen.getByText("Colours from BB · No preset")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Reset to theme…" })).toBeNull();
    expect(cells("background.glass")).toEqual(["Glass", "—", "30%", "Your setting", expect.anything()]);
    expect(within(rowOf("background.glass")).getByRole("button", { name: "Glass: reset to the default, 0%" }).textContent).toBe("Reset setting");
  });

  it("edited: theme value, in use and source; the theme's value is one click away", async () => {
    const w = await edited();
    await render(w);
    // The name comes from BB's theme catalog, read after the status.
    expect(await screen.findByRole("heading", { name: "Rain" })).toBeTruthy();
    const applied = (await w.status()).appliedAt!;
    expect(screen.getByText(`Preset from acme-themes 1.2.0 · Applied ${formatTime(applied)}`)).toBeTruthy();
    expect(cells("background.glass").slice(0, 4)).toEqual(["Glass", "50%", "20%", "Your edit"]);
    // Chat holds no edit, so it starts closed.
    const chat = screen.getByRole("button", { name: "Chat" });
    expect(chat.getAttribute("aria-expanded")).toBe("false");
    fireEvent.click(chat);
    expect(cells("chat.codeChips").slice(0, 4)).toEqual(["Code chips", "Off", "Off", "Theme"]);
    expect(within(rowOf("background.glass")).getByRole("button", { name: "Glass: use 50%, the theme value" }).textContent).toBe("Use 50%");
    const show = screen.getByRole("combobox", { name: "Show" });
    expect(within(show).getByRole("option", { name: "Your edits (2)" })).toBeTruthy();
  });

  it("applying: names the newly selected theme while the previous one stays in use", async () => {
    const w = await edited();
    w.store.claim(DUSK);
    await render(w);
    expect(await screen.findByRole("heading", { name: "Dusk" })).toBeTruthy();
    expect(screen.getByText("Applying Dusk…")).toBeTruthy();
    expect(cells("background.glass").slice(0, 4)).toEqual(["Glass", "50%", "20%", "Your edit"]);
  });

  it("fallback: the row shows requested, effective and reason, and counts as needing attention", async () => {
    const w = await load();
    w.publish(RAIN, { "background.media": { failed: "unavailable", source: { url: "https://example.com/rain.webm" } } });
    await render(w);
    expect(screen.getByText(/Applied with 1 fallback/)).toBeTruthy();
    expect(cells("background.media").slice(0, 4)).toEqual(["Media", "https://example.com/rain.webm", "None", "Fallback"]);
    const details = within(rowOf("background.media")).getByRole("button", { name: "Details for Media" });
    expect(details.getAttribute("aria-expanded")).toBe("false");
    fireEvent.click(details);
    expect(details.getAttribute("aria-expanded")).toBe("true");
    const panel = document.getElementById(details.getAttribute("aria-controls")!)!;
    expect(panel.textContent).toContain("Requested: https://example.com/rain.webm");
    expect(panel.textContent).toContain("In use: None");
    expect(panel.textContent).toMatch(/Reason: .+/);
    expect(within(screen.getByRole("combobox", { name: "Show" })).getByRole("option", { name: "Needs attention (1)" })).toBeTruthy();
  });

  it("a colour row and the header link to BB Appearance, which owns the palette", async () => {
    const w = await edited();
    const slot = await render(w);
    const change = screen.getByRole("link", { name: "Change in Appearance" });
    expect(change.getAttribute("href")).toContain("appearance");
    fireEvent.click(change);
    expect(slot.inspection.navigateCalls).toContainEqual({ method: "experimental_toSettings", target: { section: "appearance" } });
    const colours = rowOf("colours");
    expect(within(colours).getByRole("link", { name: "BB Appearance" }).getAttribute("href")).toContain("appearance");
    expect(within(colours).queryByRole("button")).toBeNull();
  });
});

describe("Theme view: filters, search and groups", () => {
  it("filters by source and searches by name; groups open on first visit only for edits or problems", async () => {
    const w = await edited();
    await render(w);
    expect(screen.getByRole("button", { name: "Background" }).getAttribute("aria-expanded")).toBe("true");
    expect(screen.getByRole("button", { name: "Chat" }).getAttribute("aria-expanded")).toBe("false");
    fireEvent.change(screen.getByRole("combobox", { name: "Show" }), { target: { value: "edits" } });
    expect([...document.querySelectorAll("[data-gnx-row]")].map((row) => row.getAttribute("data-gnx-row"))).toEqual(["background.glass", "background.fit"]);
    fireEvent.change(screen.getByRole("combobox", { name: "Show" }), { target: { value: "all" } });
    fireEvent.change(screen.getByRole("searchbox", { name: "Find a setting" }), { target: { value: "code chips" } });
    expect([...document.querySelectorAll("[data-gnx-row]")].map((row) => row.getAttribute("data-gnx-row"))).toEqual(["chat.codeChips"]);
  });
});

describe("Theme view: narrow panels", () => {
  it("each value carries its own label for a narrow panel, the actions follow the values, and a reset label truncates with its full name kept", async () => {
    const w = await load();
    w.publish(RAIN, { "background.glass": 0.5 });
    w.edit({ "background.glass": 0.2 });
    await render(w);
    const view = document.querySelector("[data-gnx-theme-view]")!;
    expect(view.className).toContain("@container");
    const row = rowOf("background.glass");
    const [name, theme, inUse, source, actions] = within(row).getAllByRole("cell");
    expect(name!.textContent).toBe("Glass");
    expect([theme, inUse, source].map((cell) => cell!.querySelector("[data-gnx-label]")?.textContent)).toEqual(["Theme value", "In use", "Source"]);
    for (const cell of [theme, inUse, source]) expect(cell!.querySelector("[data-gnx-label]")!.className).toMatch(/(^| )hidden( |$)/);
    expect(row.className).toContain("@max-[40rem]:flex-col");
    expect(within(actions!).getAllByRole("button").map((button) => button.textContent)).toEqual(["Use 50%"]);
    const reset = within(actions!).getByRole("button", { name: "Glass: use 50%, the theme value" });
    expect(reset.querySelector(".truncate")?.textContent).toBe("Use 50%");
    expect(reset.className).toContain("max-w-full");
    for (const header of document.querySelectorAll("thead")) expect(header.className).toContain("@max-[40rem]:hidden");
    expect(screen.getAllByRole("table").length).toBeGreaterThan(1);
  });
});

describe("Theme view: group headings", () => {
  it("each group title button holds a decorative chevron that turns with its expanded state", async () => {
    const w = await edited();
    await render(w);
    const heading = document.querySelector<HTMLButtonElement>('[data-gnx-group="background"]')!;
    const chevron = () => heading.querySelector("svg[data-gnx-chevron]")!;
    expect(chevron().getAttribute("aria-hidden")).toBe("true");
    expect(heading.getAttribute("aria-expanded")).toBe("true");
    expect(chevron().getAttribute("class")).toContain("rotate-90");
    expect(heading.textContent).toBe("Background");
    fireEvent.click(heading);
    expect(heading.getAttribute("aria-expanded")).toBe("false");
    expect(chevron().getAttribute("class")).not.toContain("rotate-90");
  });
});

describe("Theme view: problems in search", () => {
  it("a dropped setting shows on an exact path search, under Needs attention without No settings match, and the empty state only when nothing shows", async () => {
    const w = await load();
    w.publish(RAIN, { "background.glass": 7, "background.fit": "cover" });
    await render(w);
    const problems = () => screen.queryByRole("list", { name: "Not applied from this theme" });
    const empty = () => screen.queryByText("No settings match.");
    const search = screen.getByRole("searchbox", { name: "Find a setting" });

    fireEvent.change(screen.getByRole("combobox", { name: "Show" }), { target: { value: "attention" } });
    expect(problems()?.textContent).toContain("background.glass");
    expect(empty()).toBeNull();

    fireEvent.change(search, { target: { value: "background.glass" } });
    expect(problems()?.textContent).toContain("background.glass");
    expect(empty()).toBeNull();

    fireEvent.change(screen.getByRole("combobox", { name: "Show" }), { target: { value: "all" } });
    expect(problems()?.textContent).toContain("background.glass");
    expect(rowOf("background.glass")).toBeTruthy();

    fireEvent.change(search, { target: { value: "nothing like this" } });
    expect(problems()).toBeNull();
    expect(empty()).not.toBeNull();
  });
});

describe("Theme view: resets", () => {
  it("one setting: a checked inherit against the revision shown; the row then shows the theme's value", async () => {
    const w = await edited();
    await render(w);
    const shown = await w.status();
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "Glass: use 50%, the theme value" })));
    expect(inherits(w)).toEqual([{ paths: ["background.glass"], expected: { epoch: shown.epoch, revision: shown.revision } }]);
    await waitFor(() => expect(cells("background.glass").slice(0, 4)).toEqual(["Glass", "50%", "50%", "Theme"]));
    expect((await w.status()).leaves["background.glass"]).toMatchObject({ source: "preset" });
  });

  it("a group: the dialog names its scope and count; confirm resets exactly those, cancel returns focus", async () => {
    const w = await edited();
    w.edit({ "chat.codeChips": true });
    await render(w);
    const open = screen.getByRole("button", { name: "Use theme values in Background" });
    open.focus();
    fireEvent.click(open);
    let dialog = screen.getByRole("dialog", { name: "Use theme values in Background?" });
    expect(within(dialog).getAllByRole("listitem").map((item) => item.textContent)).toEqual(["Glass: 20% → 50%", "Fit: Contain → Cover"]);
    fireEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(document.activeElement).toBe(screen.getByRole("button", { name: "Use theme values in Background" }));
    expect(inherits(w)).toEqual([]);

    fireEvent.click(screen.getByRole("button", { name: "Use theme values in Background" }));
    dialog = screen.getByRole("dialog", { name: "Use theme values in Background?" });
    const shown = await w.status();
    await act(async () => fireEvent.click(within(dialog).getByRole("button", { name: "Reset 2 settings" })));
    expect(inherits(w)).toEqual([{ paths: ["background.glass", "background.fit"], expected: { epoch: shown.epoch, revision: shown.revision } }]);
    await waitFor(() => expect(cells("background.fit").slice(2, 4)).toEqual(["Cover", "Default"]));
    expect(cells("chat.codeChips").slice(2, 4)).toEqual(["On", "Your edit"]);
  });

  it("Reset to theme names the palette, lists every edit and sends what was reviewed; if the edits changed meanwhile it shows the new list instead", async () => {
    const w = await edited();
    const reapplied: unknown[] = [];
    const rpc: Handlers = {
      ...w.rpc,
      "theme.reapply": async (input) => {
        reapplied.push(input);
        return { outcome: "published", status: await w.status() };
      },
    };
    await render(w, rpc);
    await screen.findByRole("heading", { name: "Rain" });
    fireEvent.click(screen.getByRole("button", { name: "Reset to theme…" }));
    const dialog = screen.getByRole("dialog", { name: "Reset to Rain?" });
    expect(within(dialog).getAllByRole("listitem").map((item) => item.textContent)).toEqual(["Glass: 20% → 50%", "Fit: Contain → Cover"]);
    w.edit({ "chat.codeChips": true });
    await act(async () => fireEvent.click(within(dialog).getByRole("button", { name: "Reset to Rain" })));
    expect(reapplied).toEqual([]);
    expect(within(dialog).getByText("Your edits changed since this opened. Check the list again.")).toBeTruthy();
    await waitFor(() => expect(within(dialog).getAllByRole("listitem")).toHaveLength(3));
    const shown = await w.status();
    await act(async () => fireEvent.click(within(dialog).getByRole("button", { name: "Reset to Rain" })));
    expect(reapplied).toEqual([{ expected: { epoch: shown.epoch, revision: shown.revision, identity: RAIN, activationRev: shown.activationRev } }]);
  });

  it("A→B with the same edits: the dialog asks again naming the new palette, and nothing is sent", async () => {
    const w = await edited();
    const reapplied: unknown[] = [];
    await render(w, { ...w.rpc, "theme.reapply": async (input) => (reapplied.push(input), { outcome: "published", status: await w.status() }) });
    await screen.findByRole("heading", { name: "Rain" });
    fireEvent.click(screen.getByRole("button", { name: "Reset to theme…" }));
    const dialog = screen.getByRole("dialog", { name: "Reset to Rain?" });
    w.publish(DUSK, { "background.glass": 0.5, "chat.codeChips": false });
    w.edit({ "background.glass": 0.2, "background.fit": "contain" });
    await act(async () => fireEvent.click(within(dialog).getByRole("button", { name: "Reset to Rain" })));
    expect(reapplied).toEqual([]);
    await screen.findByRole("dialog", { name: "Reset to Dusk?" });
    expect(screen.getByText("The theme changed since this opened. Check the list again.")).toBeTruthy();
  });

  it("A→B with no edits on either: the dialog asks again naming the new palette, and nothing is sent", async () => {
    const w = await load();
    w.publish(RAIN, { "background.glass": 0.5 });
    const reapplied: unknown[] = [];
    await render(w, { ...w.rpc, "theme.reapply": async (input) => (reapplied.push(input), { outcome: "published", status: await w.status() }) });
    await screen.findByRole("heading", { name: "Rain" });
    fireEvent.click(screen.getByRole("button", { name: "Reset to theme…" }));
    const dialog = screen.getByRole("dialog", { name: "Reset to Rain?" });
    w.publish(DUSK, { "background.glass": 0.5 });
    await act(async () => fireEvent.click(within(dialog).getByRole("button", { name: "Reset to Rain" })));
    expect(reapplied).toEqual([]);
    await screen.findByRole("dialog", { name: "Reset to Dusk?" });
  });

  it("A→B→A with no edits: the palette matches again but its activation does not, so the dialog asks again", async () => {
    const w = await load();
    w.publish(RAIN, { "background.glass": 0.5 });
    const reapplied: unknown[] = [];
    await render(w, { ...w.rpc, "theme.reapply": async (input) => (reapplied.push(input), { outcome: "published", status: await w.status() }) });
    await screen.findByRole("heading", { name: "Rain" });
    fireEvent.click(screen.getByRole("button", { name: "Reset to theme…" }));
    const dialog = screen.getByRole("dialog", { name: "Reset to Rain?" });
    w.publish(DUSK, { "background.glass": 0.5 });
    w.publish(RAIN, { "background.glass": 0.5 });
    await act(async () => fireEvent.click(within(dialog).getByRole("button", { name: "Reset to Rain" })));
    expect(reapplied).toEqual([]);
    expect(screen.getByText("The theme changed since this opened. Check the list again.")).toBeTruthy();
  });

  it("another palette claimed but not yet applied: nothing is sent", async () => {
    const w = await edited();
    const reapplied: unknown[] = [];
    await render(w, { ...w.rpc, "theme.reapply": async (input) => (reapplied.push(input), { outcome: "published", status: await w.status() }) });
    await screen.findByRole("heading", { name: "Rain" });
    fireEvent.click(screen.getByRole("button", { name: "Reset to theme…" }));
    const dialog = screen.getByRole("dialog", { name: "Reset to Rain?" });
    w.store.claim(DUSK);
    await act(async () => fireEvent.click(within(dialog).getByRole("button", { name: "Reset to Rain" })));
    expect(reapplied).toEqual([]);
  });

  it("a change the re-read missed: the server refuses the reviewed basis and the dialog asks again with what is in use now", async () => {
    const w = await edited();
    let stale: unknown = null;
    const rpc: Handlers = {
      ...w.rpc,
      // The confirm's re-read answers from before the switch, as a read racing a commit can.
      "theme.status": async (input) => stale ?? w.rpc["theme.status"]!(input),
    };
    await render(w, rpc);
    await screen.findByRole("heading", { name: "Rain" });
    fireEvent.click(screen.getByRole("button", { name: "Reset to theme…" }));
    const dialog = screen.getByRole("dialog", { name: "Reset to Rain?" });
    stale = await w.status();
    w.publish(DUSK, { "background.glass": 0.5, "chat.codeChips": false });
    w.edit({ "background.glass": 0.2, "background.fit": "contain" });
    await act(async () => fireEvent.click(within(dialog).getByRole("button", { name: "Reset to Rain" })));
    stale = null;
    const sent = w.calls.filter((call) => call.method === "theme.reapply");
    expect(sent).toHaveLength(1);
    expect(sent[0]!.input).toMatchObject({ expected: { identity: RAIN } });
    expect((await w.status()).leaves["background.glass"]).toMatchObject({ value: 0.2, source: "edit" });
    await screen.findByRole("dialog", { name: "Reset to Dusk?" });
    expect(screen.getByText("The theme changed since this opened. Check the list again.")).toBeTruthy();
  });

  describe("while Confirm re-reads the status", () => {
    async function held() {
      const w = await edited();
      const reapplied: unknown[] = [];
      let release: (() => void) | null = null;
      const rpc: Handlers = {
        ...w.rpc,
        "theme.status": async (input) => {
          if (release === null && hold) await new Promise<void>((resolve) => (release = resolve));
          return w.rpc["theme.status"]!(input);
        },
        "theme.reapply": async (input) => (reapplied.push(input), { outcome: "published", status: await w.status() }),
      };
      let hold = false;
      await render(w, rpc);
      await screen.findByRole("heading", { name: "Rain" });
      const opener = screen.getByRole("button", { name: "Reset to theme…" });
      opener.focus();
      fireEvent.click(opener);
      const dialog = screen.getByRole("dialog", { name: "Reset to Rain?" });
      hold = true;
      const confirm = within(dialog).getByRole("button", { name: "Reset to Rain" });
      return { w, reapplied, dialog, confirm, opener, release: async () => act(async () => release?.()) };
    }

    it("Cancel: the dialog closes, focus returns, and no reset is sent once the read answers", async () => {
      const { reapplied, dialog, confirm, opener, release } = await held();
      await act(async () => fireEvent.click(confirm));
      expect((confirm as HTMLButtonElement).disabled).toBe(true);
      fireEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));
      expect(screen.queryByRole("dialog")).toBeNull();
      expect(document.activeElement).toBe(opener);
      await release();
      await act(async () => {});
      expect(reapplied).toEqual([]);
    });

    it("Escape: the dialog closes and no reset is sent once the read answers", async () => {
      const { reapplied, dialog, confirm, release } = await held();
      await act(async () => fireEvent.click(confirm));
      fireEvent.keyDown(dialog, { key: "Escape" });
      expect(screen.queryByRole("dialog")).toBeNull();
      await release();
      await act(async () => {});
      expect(reapplied).toEqual([]);
    });

    it("a double click sends one reset", async () => {
      const { reapplied, confirm, release } = await held();
      await act(async () => {
        fireEvent.click(confirm);
        fireEvent.click(confirm);
      });
      await release();
      await waitFor(() => expect(reapplied).toHaveLength(1));
      await act(async () => {});
      expect(reapplied).toHaveLength(1);
    });
  });

  it("a stale reset offers Keep current and Apply mine; Apply mine sends it again against the current revision", async () => {
    const w = await edited();
    await render(w);
    w.edit({ "background.glass": 0.3 });
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "Glass: use 50%, the theme value" })));
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toContain("Glass changed elsewhere: now 30%");
    await waitFor(() => expect(cells("background.glass").slice(2, 4)).toEqual(["30%", "Your edit"]));
    const current = await w.status();
    await act(async () => fireEvent.click(within(alert).getByRole("button", { name: "Apply mine" })));
    expect(inherits(w).at(-1)).toEqual({ paths: ["background.glass"], expected: { epoch: current.epoch, revision: current.revision } });
    await waitFor(() => expect(cells("background.glass").slice(2, 4)).toEqual(["50%", "Theme"]));
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("Keep current leaves the setting as it is", async () => {
    const w = await edited();
    await render(w);
    w.edit({ "background.glass": 0.3 });
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "Glass: use 50%, the theme value" })));
    const alert = await screen.findByRole("alert");
    const before = inherits(w).length;
    fireEvent.click(within(alert).getByRole("button", { name: "Keep current" }));
    expect(screen.queryByRole("alert")).toBeNull();
    expect(inherits(w)).toHaveLength(before);
    expect(document.activeElement).toBe(rowOf("background.glass"));
  });

  it("a failed reset rolls back to the confirmed value, says why, and keeps focus on the row's control", async () => {
    const w = await edited();
    let reject!: (error: Error) => void;
    const rpc: Handlers = { ...w.rpc, "theme.inherit": () => new Promise((_resolve, rejectWith) => (reject = rejectWith)) };
    await render(w, rpc);
    const button = screen.getByRole("button", { name: "Glass: use 50%, the theme value" });
    button.focus();
    await act(async () => fireEvent.click(button));
    expect(cells("background.glass").slice(2, 4)).toEqual(["50%", "Saving…"]);
    expect(rowOf("background.glass").getAttribute("aria-busy")).toBe("true");
    await act(async () => reject(new Error("The server is not reachable.")));
    expect(cells("background.glass").slice(2, 4)).toEqual(["20%", "Your edit"]);
    expect(screen.getByRole("alert").textContent).toBe("Could not reset Glass: The server is not reachable.");
    expect(document.activeElement).toBe(screen.getByRole("button", { name: "Glass: use 50%, the theme value" }));
  });
});

describe("Theme view: focus when a row leaves the list", () => {
  it("moves to the next row shown, else the previous, else the filter", async () => {
    const w = await edited();
    await render(w);
    fireEvent.change(screen.getByRole("combobox", { name: "Show" }), { target: { value: "edits" } });
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "Glass: use 50%, the theme value" })));
    await waitFor(() => expect(document.activeElement).toBe(rowOf("background.fit")));
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "Fit: use Cover, the default" })));
    await waitFor(() => expect(document.activeElement).toBe(screen.getByRole("combobox", { name: "Show" })));
    expect(document.querySelector("[data-gnx-row]:not([data-gnx-row=colours])")).toBeNull();
  });
});

describe("Theme view: focus when the change signal's re-read lands before the reset's reply", () => {
  it("still moves focus as the reset asked, though the reply is older than what is shown", async () => {
    const w = await edited();
    let answer: (() => void) | null = null;
    const rpc: Handlers = {
      ...w.rpc,
      // The write commits at once; its reply is held until the signal's re-read has been shown.
      "theme.inherit": async (input) => {
        const reply = await w.rpc["theme.inherit"]!(input);
        await new Promise<void>((resolve) => (answer = resolve));
        return reply;
      },
    };
    const slot = await render(w, rpc);
    fireEvent.change(screen.getByRole("combobox", { name: "Show" }), { target: { value: "edits" } });
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "Glass: use 50%, the theme value" })));
    await waitFor(() => expect(answer).not.toBeNull());
    const head = await w.status();
    await slot.emitRealtime(APPEARANCE_CHANGED_CHANNEL, { seq: head.seq, epoch: head.epoch });
    await waitFor(() => expect(document.querySelector('[data-gnx-row="background.glass"]')).toBeNull());
    await act(async () => answer!());
    await waitFor(() => expect(document.activeElement).toBe(rowOf("background.fit")));
  });
});

describe("Theme view: refresh", () => {
  it("re-reads on a change signal for a commit it has not shown", async () => {
    const w = await edited();
    const slot = await render(w);
    w.edit({ "background.glass": 0.35 });
    const head = await w.status();
    await slot.emitRealtime(APPEARANCE_CHANGED_CHANNEL, { seq: head.seq, epoch: head.epoch });
    await waitFor(() => expect(cells("background.glass")[2]).toBe("35%"));
  });
});

describe("Theme view: preview", () => {
  it("switches sample and mode locally: the palette selection and the page's mode are left alone", async () => {
    const w = await edited();
    const slot = await render(w);
    const rootClass = document.documentElement.className;
    const preview = () => document.querySelector<HTMLElement>("[data-gnx-preview]")!;
    expect(preview().getAttribute("data-gnx-preview")).toBe("new-thread");
    fireEvent.click(screen.getByRole("radio", { name: "Chat" }));
    expect(preview().getAttribute("data-gnx-preview")).toBe("chat");
    fireEvent.click(screen.getByRole("radio", { name: "Component" }));
    expect(preview().getAttribute("data-gnx-preview")).toBe("component");
    const mode = screen.getByRole("combobox", { name: "Mode" });
    fireEvent.change(mode, { target: { value: "dark" } });
    expect(preview().classList.contains("dark")).toBe(true);
    fireEvent.change(mode, { target: { value: "light" } });
    expect(preview().classList.contains("light")).toBe(true);
    expect(preview().classList.contains("dark")).toBe(false);
    fireEvent.change(mode, { target: { value: "current" } });
    expect(preview().classList.contains("light") || preview().classList.contains("dark")).toBe(false);
    expect(document.documentElement.className).toBe(rootClass);
    expect(slot.inspection.sdkCalls.filter((call) => call.method !== "theme.catalog")).toEqual([]);
    expect(w.calls.filter((call) => call.method !== "theme.status")).toEqual([]);
  });
});
