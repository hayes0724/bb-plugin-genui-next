// @vitest-environment jsdom
//
// Settings → Generative UI → Style against a real store and service: shared
// radio groups marking the default, a change written and shown, reset only
// for the person's own value, a stale write restoring what is saved, and a
// component's own settings, only those it supports.
import Database from "better-sqlite3";
import { act, cleanup, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { loadPluginApp, renderSlot, type RenderedSlot } from "@get-bb/plugin-sdk/testing/app";
import { afterEach, describe, expect, it } from "vitest";
import { APPEARANCE_CHANGED_CHANNEL, type ChangeSignal } from "../appearance/model";
import { appearanceFamilies, appearancePaths } from "../appearance/paths";
import { createAppearanceStore } from "../appearance/store";
import { backgroundCopy } from "../background/legacy-copy";
import { MIGRATIONS } from "../migrations";
import { BUILTIN_PACKS } from "./engine";
import { managerHandlers } from "./manager-rpc";
import { componentStylePath, LIBRARIES_PATH, stylePath } from "./paths";
import { createCatalogTable } from "./persist";
import type { PackInput } from "./schema";
import { createGenuiService, type GenuiService } from "./service";
import { StyleSection } from "./style-section";
import { component, envFor, pack } from "./test-fixtures";

const styled = pack("styled", [component("styled/tile@1", { style: ["density", "radius"] })], { name: "Styled" });
const installed: PackInput[] = [...BUILTIN_PACKS, styled];

const opened: Database.Database[] = [];
let signals: ChangeSignal[] = [];
afterEach(() => {
  cleanup();
  opened.splice(0).forEach((db) => db.close());
});

function service(): GenuiService {
  const db = new Database(":memory:");
  opened.push(db);
  for (const statement of MIGRATIONS) db.exec(statement);
  const table = { ...createCatalogTable({ env: envFor(installed), builtins: installed }), builtins: [] };
  const store = createAppearanceStore(db, { paths: appearancePaths, families: appearanceFamilies, copy: backgroundCopy, catalog: table });
  store.start();
  const genui = createGenuiService(db, store, table, { publish: (signal) => void signals.push(signal as ChangeSignal) });
  write(genui, { [LIBRARIES_PATH]: ["core", "interactive", "styled"] });
  return genui;
}

function write(genui: GenuiService, set: Record<string, unknown>): void {
  const { appearance } = genui.read();
  const expected = { epoch: appearance.epoch, revision: appearance.revision };
  const shown = genui.preview({ expected, set });
  if (!shown.ok || !("preview" in shown)) throw new Error(`preview refused: ${JSON.stringify(shown)}`);
  const done = genui.write({ expected, set, preview: shown.preview });
  if (!done.ok) throw new Error(`write refused: ${JSON.stringify(done)}`);
}

async function open(genui: GenuiService): Promise<{ slot: RenderedSlot; flush(): Promise<void> }> {
  await loadPluginApp(() => import("../../app"));
  const handlers = managerHandlers(genui, new Set(["core", "interactive"])) as Record<string, (input: never) => unknown>;
  const rpc = Object.fromEntries(Object.entries(handlers).map(([method, run]) => [method, async (input: never) => JSON.parse(JSON.stringify(run(input)))]));
  signals = [];
  const slot = renderSlot({ id: "style", component: StyleSection } as never, {}, { rpc: rpc as never });
  await screen.findByRole("radiogroup", { name: "Density" });
  return {
    slot,
    flush: async () => {
      for (const signal of signals.splice(0)) await slot.emitRealtime(APPEARANCE_CHANGED_CHANNEL, signal);
    },
  };
}

const radios = (group: string) =>
  within(screen.getByRole("radiogroup", { name: group }))
    .getAllByRole("radio")
    .map((r) => `${r.textContent}${r.getAttribute("aria-checked") === "true" ? " ✓" : ""}`);
const click = (el: Element) => act(async () => void fireEvent.click(el));

describe("shared style", () => {
  it("checks the effective value, marks the default, and offers no reset before the person sets one", async () => {
    await open(service());
    expect(radios("Density")).toEqual(["Compact", "Comfortable · Default ✓", "Roomy"]);
    expect(radios("Corner radius")).toEqual(["Follow BB radius · Default ✓", "Small", "Medium"]);
    expect(screen.queryByRole("button", { name: /reset/i })).toBeNull();
  });

  it("writes a choice, shows it, and resets it to the default", async () => {
    const genui = service();
    const view = await open(genui);
    await click(within(screen.getByRole("radiogroup", { name: "Density" })).getByRole("radio", { name: "Compact" }));
    expect(genui.read().appearance.values[stylePath("density")]).toBe("compact");
    await view.flush();
    await waitFor(() => expect(radios("Density")).toEqual(["Compact ✓", "Comfortable · Default", "Roomy"]));
    await click(screen.getByRole("button", { name: "Density: reset to the default" }));
    expect(genui.read().appearance.values[stylePath("density")]).toBe("comfortable");
    await view.flush();
    await waitFor(() => expect(screen.queryByRole("button", { name: /reset/i })).toBeNull());
  });

  it("says so when another window changed it first, and shows what is saved", async () => {
    const genui = service();
    await open(genui);
    write(genui, { [stylePath("density")]: "roomy" });
    await click(within(screen.getByRole("radiogroup", { name: "Density" })).getByRole("radio", { name: "Compact" }));
    expect(genui.read().appearance.values[stylePath("density")]).toBe("roomy");
    expect((await screen.findByRole("alert")).textContent).toMatch(/changed in another window/);
    await waitFor(() => expect(radios("Density")).toEqual(["Compact", "Comfortable · Default", "Roomy ✓"]));
  });
});

/** The look each view in the shared sample drew with, and the card's classes. */
function sample() {
  const root = document.querySelector("[data-gnx-style-sample]");
  const card = root?.querySelector('[data-gnx-fence-view="core.card"]') ?? null;
  const looks = Object.fromEntries([...(root?.querySelectorAll("[data-gnx-fence-view]") ?? [])].map((view) => [view.getAttribute("data-gnx-fence-view"), view.getAttribute("data-gnx-look")]));
  return { looks, card: card?.getAttribute("class")?.split(" ") ?? [] };
}

describe("the shared sample", () => {
  it("draws a shared change, lets a component's own value win, and goes back to the shared one when the override is removed", async () => {
    const genui = service();
    const view = await open(genui);
    await waitFor(() => expect(sample().looks["core.card"]).toBe("density=comfortable radius=inherit surface=flat border=subtle"));
    expect(sample().looks).toEqual({
      "core.card": "density=comfortable radius=inherit surface=flat border=subtle",
      "core.text": null,
      "interactive.slider": "density=comfortable border=subtle accent=primary",
      "interactive.button": "radius=inherit border=subtle",
    });
    expect(sample().card).toContain("p-3");

    await click(within(screen.getByRole("radiogroup", { name: "Density" })).getByRole("radio", { name: "Compact" }));
    await view.flush();
    await waitFor(() => expect(sample().card).toContain("p-2"));
    expect(sample().looks["interactive.slider"]).toBe("density=compact border=subtle accent=primary");

    act(() => void fireEvent.change(screen.getByLabelText("Component"), { target: { value: "core/card@1" } }));
    await act(async () => void fireEvent.change(screen.getByLabelText("Density", { selector: "select" }), { target: { value: "roomy" } }));
    expect(genui.read().appearance.values[componentStylePath("core/card@1", "density")]).toBe("roomy");
    await view.flush();
    await waitFor(() => expect(sample().card).toContain("p-5"));
    expect(sample().looks["interactive.slider"]).toBe("density=compact border=subtle accent=primary");
    const own = document.querySelector("[data-gnx-style-component] [data-gnx-fence-view='core.card']");
    expect(own?.getAttribute("data-gnx-look")).toBe("density=roomy radius=inherit surface=flat border=subtle");

    await act(async () => void fireEvent.change(screen.getByLabelText("Density", { selector: "select" }), { target: { value: "" } }));
    await view.flush();
    await waitFor(() => expect(sample().card).toContain("p-2"));
    expect(sample().looks["core.card"]).toBe("density=compact radius=inherit surface=flat border=subtle");
  });

  it("draws the accent on the slider and the border on the card, the slider and the button", async () => {
    const genui = service();
    const view = await open(genui);
    await waitFor(() => expect(sample().looks["interactive.slider"]).toBe("density=comfortable border=subtle accent=primary"));
    await click(within(screen.getByRole("radiogroup", { name: "Accent" })).getByRole("radio", { name: /Neutral/ }));
    await click(within(screen.getByRole("radiogroup", { name: "Borders" })).getByRole("radio", { name: /Strong/ }));
    await view.flush();
    await waitFor(() => expect(sample().looks["interactive.slider"]).toBe("density=comfortable border=strong accent=neutral"));
    expect(document.querySelector('[data-gnx-style-sample] input[type="range"]')?.getAttribute("class")).toContain("accent-foreground");
    expect(sample().looks["interactive.button"]).toBe("radius=inherit border=strong");
    expect(sample().card).toContain("border-foreground/50");
  });
});

describe("the sample's preview", () => {
  it("draws the card, text, slider and button with the interactive library off, and writes nothing", () => {
    const genui = service();
    write(genui, { [LIBRARIES_PATH]: ["core"] });
    const before = genui.read().appearance.revision;
    const shown = managerHandlers(genui, new Set(["core", "interactive"]))["genui.manager.preview"]({ sample: "style" });
    if (!shown.ok) throw new Error(JSON.stringify(shown));
    expect(shown.examples).toEqual([
      {
        title: "Sample",
        code: 'root = CoreCardV1("Build status", [n1, n2, n3])\nn1 = CoreTextV1("How a reply\'s components look with this style.")\nn2 = InteractiveSliderV1("Level", 40, 0, 100, 5)\nn3 = InteractiveButtonV1("Choose")',
        reason: null,
      },
    ]);
    expect(Object.keys(shown.answer.style.perComponent)).toEqual(expect.arrayContaining(["core/card@1", "interactive/slider@1", "interactive/button@1"]));
    expect(genui.read().appearance.revision).toBe(before);
  });
});

describe("per component", () => {
  it("lists components with settings of their own, and offers only the settings it supports", async () => {
    const genui = service();
    const view = await open(genui);
    const picker = screen.getByLabelText("Component");
    expect([...picker.querySelectorAll("option")].map((o) => o.textContent)).toEqual([
      "Choose a component",
      "Core / CoreCardV1",
      "Core / CoreStackV1",
      "Interactive / InteractiveSliderV1",
      "Interactive / InteractiveButtonV1",
      "Styled / StyledTileV1",
    ]);
    act(() => void fireEvent.change(picker, { target: { value: "styled/tile@1" } }));
    const radius = screen.getByLabelText("Corner radius", { selector: "select" }) as HTMLSelectElement;
    expect(screen.queryByLabelText("Surface", { selector: "select" })).toBeNull();
    expect([...radius.options].map((o) => o.textContent)).toEqual(["Inherit: Follow BB radius, from the default", "Follow BB radius", "Small", "Medium"]);

    await act(async () => void fireEvent.change(radius, { target: { value: "inherit" } }));
    expect(genui.read().appearance.values[componentStylePath("styled/tile@1", "radius")]).toBe("inherit");
    await view.flush();
    await waitFor(() => expect((screen.getByLabelText("Corner radius", { selector: "select" }) as HTMLSelectElement).value).toBe("inherit"));
    const after = screen.getByLabelText("Corner radius", { selector: "select" }) as HTMLSelectElement;
    expect(after.options[0]!.textContent).toBe("Remove override (Follow BB radius, from the default)");

    await act(async () => void fireEvent.change(after, { target: { value: "" } }));
    expect(genui.read().appearance.values[componentStylePath("styled/tile@1", "radius")]).toBeUndefined();
  });
});
