// @vitest-environment jsdom
//
// Settings → Generative UI → Components against a real store and service
// seeded with 100 components, 80 active: totals that no filter changes, the
// filters, a batch that would break dependants (nothing written, or one
// write that turns them off too), inline panels and their focus, unavailable
// and inactive rows, a failed import's issues, and previews that keep nothing.
import Database from "better-sqlite3";
import { act, cleanup, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { loadPluginApp, renderSlot, type RenderedSlot } from "@get-bb/plugin-sdk/testing/app";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { APPEARANCE_CHANGED_CHANNEL, type ChangeSignal } from "../appearance/model";
import { appearanceFamilies, appearancePaths } from "../appearance/paths";
import { createAppearanceStore } from "../appearance/store";
import { backgroundCopy } from "../background/legacy-copy";
import { MIGRATIONS } from "../migrations";
import { answersStore } from "./answers/live";
import { ComponentsSection } from "./components-section";
import { fenceMemory } from "./fence/fence-memory";
import { BUILTIN_PACKS } from "./engine";
import { createImporter } from "./import";
import { managerHandlers } from "./manager-rpc";
import { bindingPath, componentPath, LIBRARIES_PATH } from "./paths";
import { createCatalogTable } from "./persist";
import type { PackInput } from "./schema";
import { createGenuiService, type GenuiService } from "./service";
import { component, envFor, pack } from "./test-fixtures";

const range = <T,>(n: number, make: (i: number) => T): T[] => Array.from({ length: n }, (_, i) => make(i));
const pad = (n: number) => String(n).padStart(2, "0");
const reports = pack("reports", range(35, (i) => `reports/view-${pad(i)}@1`).map((id) => component(id)), { name: "Reports" });
const BUILT_IN = BUILTIN_PACKS.flatMap((p) => (p.components ?? []).map((c) => c.id));
/** Fills the catalog to 100: the built-ins, Reports 35, Alt 2, Dash 1, Deep 1 and this. */
const bulk = pack("bulk", range(100 - BUILT_IN.length - 39, (i) => `bulk/item-${pad(i)}@1`).map((id) => component(id)), { name: "Bulk" });
const alt = pack("alt", [component("alt/a@1"), component("alt/b@1")], { name: "Alt" });
const dash = pack("dash", [component("dash/board@1", { dependencies: ["reports/view-00@1"] })], {
  name: "Dash",
  // A second implementation of a Reports view, to bind.
  bindings: [{ contractId: "reports/view-01@1", implementationId: "dash.view-01", rendererKey: "dash.view-01", version: "2.0.0" }],
});
const deep = pack("deep", [component("deep/panel@1", { dependencies: ["dash/board@1"] })], {
  name: "Deep",
  bindings: [{ contractId: "reports/view-01@1", implementationId: "deep.view-01", rendererKey: "deep.view-01", version: "3.0.0" }],
});
const installed: PackInput[] = [...BUILTIN_PACKS, reports, bulk, alt, dash, deep];

const opened: Database.Database[] = [];
let signals: ChangeSignal[] = [];
beforeEach(() => {
  signals = [];
  held.clear();
  localStorage.clear();
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  opened.splice(0).forEach((db) => db.close());
});

function service(libraries = ["core", "interactive", "reports", "bulk", "dash", "deep"]): GenuiService {
  const db = new Database(":memory:");
  opened.push(db);
  for (const statement of MIGRATIONS) db.exec(statement);
  const table = { ...createCatalogTable({ env: envFor(installed), builtins: installed }), builtins: [] };
  const store = createAppearanceStore(db, { paths: appearancePaths, families: appearanceFamilies, copy: backgroundCopy, catalog: table });
  store.start();
  const genui = createGenuiService(db, store, table, { publish: (signal) => void signals.push(signal as ChangeSignal) });
  choose(genui, {
    [LIBRARIES_PATH]: libraries,
    ...Object.fromEntries(range(18, (i) => [componentPath(`bulk/item-${pad(i)}@1`), false])),
  });
  return genui;
}

function choose(genui: GenuiService, set: Record<string, unknown>): void {
  const { appearance } = genui.read();
  const expected = { epoch: appearance.epoch, revision: appearance.revision };
  const shown = genui.preview({ expected, set });
  if (!shown.ok || !("preview" in shown)) throw new Error(`preview refused: ${JSON.stringify(shown)}`);
  const done = genui.write({ expected, set, preview: shown.preview });
  if (!done.ok) throw new Error(`write refused: ${JSON.stringify(done)}`);
}

interface View {
  genui: GenuiService;
  slot: RenderedSlot;
  calls: string[];
  /** Delivers the change signals the service published, as BB would. */
  flush(): Promise<void>;
}

async function open(genui = service()): Promise<View> {
  await loadPluginApp(() => import("../../app"));
  const importer = createImporter(genui, () => Promise.reject(new Error("no providers")));
  const calls: string[] = [];
  const json = (value: unknown) => JSON.parse(JSON.stringify(value));
  const handlers = managerHandlers(genui, new Set(["core", "interactive"])) as Record<string, (input: never) => unknown>;
  const rpc: Record<string, (input: any) => Promise<unknown>> = {
    ...Object.fromEntries(Object.entries(handlers).map(([method, run]) => [method, async (input: never) => json(run(input))])),
    "genui.import.preview": async ({ sources }) => json(await importer.preview(sources)),
    "genui.import.commit": async (input) => json(await importer.commit(input)),
    "genui.custom.preview": async ({ definition, expected }) => json(genui.previewDefinition(definition, expected)),
    "genui.custom.save": async ({ definition, expected, preview }) => json(genui.saveDefinition(definition, expected, preview)),
  };
  const traced = Object.fromEntries(
    Object.entries(rpc).map(([method, run]) => [
      method,
      async (input: unknown) => {
        calls.push(method);
        await held.get(method)?.promise;
        return run(input);
      },
    ]),
  );
  signals = [];
  const slot = renderSlot({ id: "components", component: ComponentsSection } as never, {}, { rpc: traced as never });
  await screen.findByText(/^\d+ installed · \d+ active$/);
  const flush = async () => {
    for (const signal of signals.splice(0)) await slot.emitRealtime(APPEARANCE_CHANGED_CHANNEL, signal);
  };
  return { genui, slot, calls, flush };
}

/** Calls to these methods wait until released (a slow server). */
const held = new Map<string, { promise: Promise<void>; release(): void }>();
function hold(method: string): () => Promise<void> {
  let release!: () => void;
  const promise = new Promise<void>((resolve) => (release = resolve));
  held.set(method, { promise, release });
  return async () => {
    held.delete(method);
    await act(async () => release());
  };
}

const totals = () => document.querySelector("[data-gnx-totals]")!.textContent;
const shownCount = () => screen.getByRole("status").textContent;
const componentRows = () => [...document.querySelectorAll("[data-gnx-component]")].map((li) => li.getAttribute("data-gnx-component"));
const rowOf = (id: string) => document.querySelector<HTMLElement>(`[data-gnx-component="${id}"]`)!;
const search = (text: string) => act(() => void fireEvent.change(screen.getByRole("searchbox"), { target: { value: text } }));
const pick = (label: string, value: string) => act(() => void fireEvent.change(screen.getByLabelText(label), { target: { value } }));
const revision = (genui: GenuiService) => genui.read().appearance.revision;
const click = (el: Element) => act(async () => void fireEvent.click(el));

describe("totals and filters", () => {
  it("keeps 100 installed · 80 active whatever the filters and search show", async () => {
    await open();
    expect(shownCount()).toBe("Showing all 100");
    search("view-0");
    expect(totals()).toBe("100 installed · 80 active");
    expect(shownCount()).toBe("Showing 10 of 100");
    pick("Library", "bulk");
    expect(totals()).toBe("100 installed · 80 active");
    expect(componentRows()).toEqual([]);
    expect(screen.getByText("No components match.")).toBeTruthy();
    await click(screen.getAllByRole("button", { name: "Clear filters" })[1]!);
    expect(shownCount()).toBe("Showing all 100");
    pick("Status", "inactive");
    expect(componentRows()).toHaveLength(18 + 2);
    pick("Status", "all");
    pick("Origin", "builtin");
    expect(componentRows()).toEqual(BUILT_IN);
    expect(totals()).toBe("100 installed · 80 active");
  });

  it("says why each inactive component is inactive", async () => {
    await open(service(["core", "interactive", "bulk", "dash", "deep"]));
    search("board");
    expect(within(rowOf("dash/board@1")).getByText("Inactive · Reports is off")).toBeTruthy();
    search("deep");
    expect(within(rowOf("deep/panel@1")).getByText("Inactive · requires DashBoardV1")).toBeTruthy();
    search("alt/a");
    expect(within(rowOf("alt/a@1")).getByText("Inactive · Alt is off")).toBeTruthy();
    search("item-00");
    expect(within(rowOf("bulk/item-00@1")).getByText("Inactive · turned off")).toBeTruthy();
  });
});

describe("batch turn off", () => {
  const selectReportsHead = async () => {
    search("reports/view-0");
    pick("Library", "reports");
    await click(within(rowOf("reports/view-00@1")).getByRole("checkbox", { name: "Select ReportsView00V1" }));
    await click(within(rowOf("reports/view-01@1")).getByRole("checkbox", { name: "Select ReportsView01V1" }));
  };

  it("names the whole impact before writing, then writes once, turning the dependants off too", async () => {
    const view = await open();
    const before = revision(view.genui);
    await selectReportsHead();
    await click(screen.getByRole("button", { name: "Turn off selected" }));
    const panel = await screen.findByRole("group", { name: "Turn off 4 components" });
    expect(within(panel).getByText(/2 other components need what this turns off/).textContent).toBe(
      "2 other components need what this turns off, so they turn off too. Turning the original components back on won’t turn their dependants back on.",
    );
    expect(within(panel).getAllByRole("listitem").map((li) => li.textContent)).toEqual(["DashBoardV1", "DeepPanelV1", "ReportsView00V1", "ReportsView01V1"]);
    expect(document.activeElement).toBe(within(panel).getByText("Turn off 4 components", { selector: "p" }));
    expect(revision(view.genui)).toBe(before);

    await click(within(panel).getByRole("button", { name: "Turn off 4 components" }));
    expect(revision(view.genui)).toBe(before + 1);
    const values = view.genui.read().appearance.values;
    expect(["reports/view-00@1", "reports/view-01@1", "dash/board@1", "deep/panel@1"].map((id) => values[componentPath(id)])).toEqual([false, false, false, false]);
    await view.flush();
    await waitFor(() => expect(totals()).toBe("100 installed · 76 active"));
    expect(screen.queryByRole("group", { name: "Turn off 4 components" })).toBeNull();
    await waitFor(() => expect(document.activeElement).toBe(screen.getByRole("button", { name: "Turn off selected" })));
  });

  it("gives focus to the Status filter when a batch leaves nothing shown to return to", async () => {
    const view = await open();
    pick("Status", "active");
    search("reports/view-20");
    expect(componentRows()).toEqual(["reports/view-20@1"]);
    await click(screen.getByRole("checkbox", { name: "Select ReportsView20V1" }));
    const trigger = screen.getByRole("button", { name: "Turn off selected" });
    await click(trigger);
    const panel = await screen.findByRole("group", { name: "Turn off 1 component" });
    await click(within(panel).getByRole("button", { name: "Turn off 1 component" }));
    await waitFor(() => expect(document.activeElement).toBe(trigger));
    await view.flush();
    await waitFor(() => expect(screen.getByText("No components match.")).toBeTruthy());
    await waitFor(() => expect(document.activeElement).toBe(screen.getByLabelText("Status")));
  });

  it("gives focus to the Status filter when the trigger stays but its selection left the list", async () => {
    const view = await open();
    pick("Status", "active");
    search("reports/view-2");
    expect(componentRows()).toHaveLength(10);
    await click(screen.getByRole("checkbox", { name: "Select ReportsView20V1" }));
    const trigger = screen.getByRole("button", { name: "Turn off selected" });
    await click(trigger);
    await click(within(await screen.findByRole("group", { name: "Turn off 1 component" })).getByRole("button", { name: "Turn off 1 component" }));
    await waitFor(() => expect(document.activeElement).toBe(trigger));
    await view.flush();
    await waitFor(() => expect(componentRows()).toHaveLength(9));
    expect(trigger.isConnected && (trigger as HTMLButtonElement).disabled).toBe(true);
    await waitFor(() => expect(document.activeElement).toBe(screen.getByLabelText("Status")));
  });

  it("writes nothing on Cancel or Escape, and gives focus back", async () => {
    const view = await open();
    const before = revision(view.genui);
    await selectReportsHead();
    const trigger = screen.getByRole("button", { name: "Turn off selected" });
    await click(trigger);
    await click(within(await screen.findByRole("group", { name: "Turn off 4 components" })).getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(document.activeElement).toBe(trigger));
    await click(trigger);
    const panel = await screen.findByRole("group", { name: "Turn off 4 components" });
    act(() => void fireEvent.keyDown(panel, { key: "Escape" }));
    expect(screen.queryByRole("group", { name: "Turn off 4 components" })).toBeNull();
    await waitFor(() => expect(document.activeElement).toBe(trigger));
    expect(revision(view.genui)).toBe(before);
  });

  it("confirms a batch that breaks nothing too, naming how many change", async () => {
    const view = await open();
    const before = revision(view.genui);
    for (const [shown, verb] of [["bulk/item-0", "Turn on"], ["bulk/item-2", "Turn off"]] as const) {
      search(shown);
      await click(screen.getByRole("checkbox", { name: "Select all 10 shown" }));
      await click(screen.getByRole("button", { name: `${verb} selected` }));
      expect(await screen.findByRole("group", { name: `${verb} 10 components` })).toBeTruthy();
      expect(revision(view.genui)).toBe(before);
      await click(within(screen.getByRole("group", { name: `${verb} 10 components` })).getByRole("button", { name: "Cancel" }));
      await click(screen.getByRole("checkbox", { name: "Select all 10 shown" }));
    }
    search("bulk/item-0");
    await click(screen.getByRole("checkbox", { name: "Select all 10 shown" }));
    await click(screen.getByRole("button", { name: "Turn on selected" }));
    await click(within(await screen.findByRole("group", { name: "Turn on 10 components" })).getByRole("button", { name: "Turn on 10 components" }));
    expect(revision(view.genui)).toBe(before + 1);
  });

  it("selects only what is shown, and drops hidden rows from the selection", async () => {
    await open();
    search("alt/");
    await click(screen.getByRole("checkbox", { name: "Select all 2 shown" }));
    expect(screen.getAllByRole("checkbox", { checked: true }).map((c) => c.getAttribute("aria-label"))).toEqual(expect.arrayContaining(["Select AltAV1", "Select AltBV1"]));
    search("alt/a");
    search("alt/");
    expect(within(rowOf("alt/b@1")).getByRole("checkbox").getAttribute("aria-checked")).toBe("false");
  });
});

describe("libraries", () => {
  it("turns a library on at once, and asks before turning off one others need", async () => {
    const view = await open();
    const before = revision(view.genui);
    await click(screen.getByRole("checkbox", { name: "Alt" }));
    expect(revision(view.genui)).toBe(before + 1);
    expect(view.genui.read().appearance.values[LIBRARIES_PATH]).toContain("alt");
    await view.flush();
    await click(screen.getByRole("checkbox", { name: "Reports" }));
    const panel = await screen.findByRole("group", { name: "Turn off 37 components" });
    expect(within(panel).getByText(/2 other components need/)).toBeTruthy();
    expect(revision(view.genui)).toBe(before + 1);
  });

  it("refuses to remove a built-in library, and names the dependants of one others need, offering to turn it off", async () => {
    await open();
    const coreRow = screen.getByRole("checkbox", { name: "Core" }).closest("li")!;
    expect((within(coreRow).getByRole("button", { name: "Remove…" }) as HTMLButtonElement).disabled).toBe(true);
    const reportsRow = screen.getByRole("checkbox", { name: "Reports" }).closest("li")!;
    await click(within(reportsRow).getByRole("button", { name: "Remove…" }));
    const panel = await screen.findByRole("group", { name: "Reports can’t be removed" });
    expect(within(panel).getByText(/dash\/board@1 \(dash\)/)).toBeTruthy();
    expect(within(panel).getByRole("button", { name: "Turn off instead" })).toBeTruthy();
  });
});

describe("add library", () => {
  it("lists each issue of a library that can’t be added, with its code and place, and adds nothing", async () => {
    const view = await open();
    const before = view.genui.read().catalog.revision;
    await click(screen.getByRole("button", { name: "Add library…" }));
    const bad = { ...pack("broken", [component("broken/x@1", { dependencies: ["nowhere/y@1"] })]) };
    const file = new File([JSON.stringify(bad)], "broken.json", { type: "application/json" });
    await act(async () => void fireEvent.change(screen.getByLabelText("Library files (JSON)"), { target: { files: [file] } }));
    const alert = await screen.findByRole("alert");
    expect(within(alert).getByText("This library can’t be added")).toBeTruthy();
    const issue = within(alert).getAllByRole("listitem")[0]!.textContent!;
    expect(issue).toMatch(/^missing-dependency at \S+: .*nowhere\/y@1/);
    expect(screen.getByText(/From broken\.json\. Nothing was added\./)).toBeTruthy();
    expect((screen.getByRole("button", { name: "Add library" }) as HTMLButtonElement).disabled).toBe(true);
    expect(view.genui.read().catalog.revision).toBe(before);
  });
});

describe("details and previews", () => {
  it("opens as a disclosure, and labels an inactive component's sample “Preview if enabled”, with its definition", async () => {
    await open();
    search("alt/a");
    const details = within(rowOf("alt/a@1")).getByRole("button", { name: "Details" });
    expect(details.getAttribute("aria-expanded")).toBe("false");
    await click(details);
    expect(details.getAttribute("aria-expanded")).toBe("true");
    expect(await within(rowOf("alt/a@1")).findByText("Preview if enabled")).toBeTruthy();
    expect(within(rowOf("alt/a@1")).getByText("Definition")).toBeTruthy();
    expect(within(rowOf("alt/a@1")).getByText("Inactive · Alt is off (pack alt is off)")).toBeTruthy();
  });

  it("keeps nothing a person does in a preview: no fence memory or storage is written", async () => {
    const kept = vi.spyOn(fenceMemory, "setState");
    await open();
    search("interactive/slider");
    await click(within(rowOf("interactive/slider@1")).getByRole("button", { name: "Details" }));
    const preview = await waitFor(() => {
      const found = rowOf("interactive/slider@1").querySelector<HTMLInputElement>('input[type="range"]');
      if (found === null) throw new Error("no slider yet");
      return found;
    });
    expect(within(rowOf("interactive/slider@1")).getByText("Preview")).toBeTruthy();
    expect(preview.value).toBe("40");
    act(() => {
      fireEvent.keyDown(preview, { key: "ArrowRight" });
      fireEvent.keyUp(preview, { key: "ArrowRight" });
    });
    expect(preview.value).toBe("45");
    await act(async () => void (await new Promise((resolve) => setTimeout(resolve, 50))));
    expect(Object.keys(localStorage).filter((key) => key.startsWith("gnx.fence"))).toEqual([]);
    expect(kept).not.toHaveBeenCalled();
  });

  it("stages nothing in a thread's message box when a previewed Button is pressed", async () => {
    const picked = vi.spyOn(answersStore, "pick");
    const said = vi.spyOn(answersStore, "say");
    await open();
    search("interactive/button");
    await click(within(rowOf("interactive/button@1")).getByRole("button", { name: "Details" }));
    const deploy = await within(rowOf("interactive/button@1")).findByRole("button", { name: /^Deploy/ });
    await click(deploy);
    expect(picked).not.toHaveBeenCalled();
    expect(said).not.toHaveBeenCalled();
  });
});

describe("custom definitions", () => {
  const definition = (name: string, purpose = "A titled status card.") =>
    JSON.stringify({
      name,
      alias: `${name.replace(/(^|-)(\w)/g, (_, __, c: string) => c.toUpperCase())}V1`,
      purpose,
      props: [{ name: "heading", type: { type: "string", maxLength: 200 }, optional: false }],
      template: { use: "CoreCardV1", props: { title: { input: "heading" } } },
      examples: [{ title: "Basic", props: { heading: "Build" } }],
    });
  const editor = () => screen.getByLabelText(/^Definition \(JSON\)/) as HTMLTextAreaElement;
  const type = (text: string) => act(() => void fireEvent.change(editor(), { target: { value: text } }));
  const button = (name: string) => screen.getByRole("button", { name }) as HTMLButtonElement;
  const saved = (genui: GenuiService) => [...genui.read().catalog.contracts.values()].filter((c) => c.packId === "custom").map((c) => [c.id, c.descriptor.purpose, c.descriptor.implementation.version]);

  it("never saves a check of earlier text: an answer that comes after an edit is dropped", async () => {
    const view = await open();
    await click(button("Add custom component…"));
    type(definition("alpha"));
    const answer = hold("genui.custom.preview");
    await click(button("Check and preview"));
    expect(editor().readOnly).toBe(true);
    type(definition("bravo"));
    await answer();
    expect(button("Save").disabled).toBe(true);
    expect(document.querySelector("[data-gnx-manager-preview]")).toBeNull();

    await click(button("Check and preview"));
    await waitFor(() => expect(button("Save").disabled).toBe(false));
    await click(button("Save"));
    expect(saved(view.genui)).toEqual([["custom/bravo@1", "A titled status card.", "1.0.0"]]);
  });

  it("takes back a passing check once the text changes: Save turns off and the preview goes", async () => {
    await open();
    await click(button("Add custom component…"));
    type(definition("alpha"));
    await click(button("Check and preview"));
    await waitFor(() => expect(button("Save").disabled).toBe(false));
    expect(document.querySelector("[data-gnx-manager-preview]")).not.toBeNull();

    type(definition("alpha", "A changed purpose."));
    expect(button("Save").disabled).toBe(true);
    expect(document.querySelector("[data-gnx-manager-preview]")).toBeNull();
  });

  it("saves exactly the checked text, with the text read-only while the save runs", async () => {
    const view = await open();
    await click(button("Add custom component…"));
    type(definition("alpha"));
    await click(button("Check and preview"));
    await waitFor(() => expect(button("Save").disabled).toBe(false));
    const answer = hold("genui.custom.save");
    await click(button("Save"));
    expect(editor().readOnly).toBe(true);
    expect(button("Check and preview").disabled).toBe(true);
    await answer();
    expect(saved(view.genui)).toEqual([["custom/alpha@1", "A titled status card.", "1.0.0"]]);
    await waitFor(() => expect(screen.queryByLabelText(/^Definition \(JSON\)/)).toBeNull());
  });

  it("edits a saved definition from its row: the definition as saved, checked and previewed, then saved as its next revision", async () => {
    const genui = service();
    const first = genui.previewDefinition(JSON.parse(definition("status-card")), null);
    if (!first.ok) throw new Error(JSON.stringify(first));
    expect(genui.saveDefinition(JSON.parse(definition("status-card")), null, first.preview)).toMatchObject({ ok: true });
    const view = await open(genui);
    search("custom/");
    await click(within(rowOf("custom/status-card@1")).getByRole("button", { name: "Details" }));
    await click(await within(rowOf("custom/status-card@1")).findByRole("button", { name: "Edit…" }));
    expect(screen.getByRole("group", { name: "Edit StatusCardV1" })).toBeTruthy();
    expect(JSON.parse(editor().value)).toMatchObject({ name: "status-card", major: 1, template: { use: "core/card@1" } });

    type(editor().value.replace('"status-card"', '"other-card"'));
    const before = view.calls.length;
    await click(button("Check and preview"));
    expect(screen.getByRole("alert").textContent).toContain("renamed at definition.name");
    expect(view.calls.slice(before)).toEqual([]);

    type(editor().value.replace('"other-card"', '"status-card"').replace("A titled status card.", "A titled status card, edited."));
    expect(button("Save").disabled).toBe(true);
    await click(button("Check and preview"));
    await waitFor(() => expect(document.querySelector("[data-gnx-manager-preview]")).not.toBeNull());
    expect(saved(genui)).toEqual([["custom/status-card@1", "A titled status card.", "1.0.0"]]);
    await click(button("Save"));
    expect(saved(genui)).toEqual([["custom/status-card@1", "A titled status card, edited.", "1.1.0"]]);
  });
});

describe("details", () => {
  it("follow each binding change while open, overridden or not, re-reading the implementation and redrawing the preview each time", async () => {
    const view = await open();
    search("reports/view-01");
    await click(within(rowOf("reports/view-01@1")).getByRole("button", { name: "Details" }));
    const picker = () => within(rowOf("reports/view-01@1")).getByLabelText("ReportsView01V1 implementation") as HTMLSelectElement;
    await waitFor(() => expect(picker()).toBeTruthy());
    const canonical = picker().value;
    expect([...picker().options].map((o) => o.value)).toEqual([canonical, "dash.view-01", "deep.view-01"]);
    const previews = () => view.calls.filter((c) => c === "genui.manager.preview").length;

    // The second change keeps the row overridden: only the snapshot moves.
    for (const next of ["dash.view-01", "deep.view-01", canonical]) {
      const drawn = previews();
      await act(async () => void fireEvent.change(picker(), { target: { value: next } }));
      await view.flush();
      await waitFor(() => expect(picker().value).toBe(next));
      await waitFor(() => expect(previews()).toBeGreaterThan(drawn));
      expect(rowOf("reports/view-01@1").textContent.includes("· Overridden")).toBe(next !== canonical);
    }
    expect(view.genui.read().appearance.values[bindingPath("reports/view-01@1")]).toBeUndefined();
  });
});
