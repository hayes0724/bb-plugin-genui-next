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

describe("per component", () => {
  it("lists components with settings of their own, and offers only the settings it supports", async () => {
    const genui = service();
    const view = await open(genui);
    const picker = screen.getByLabelText("Component");
    expect([...picker.querySelectorAll("option")].map((o) => o.textContent)).toEqual(["Choose a component", "Styled / StyledTileV1"]);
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
