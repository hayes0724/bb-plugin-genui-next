// Add library's late answers, as one table split by the operation in flight
// (the token rule: every answer reaches the panel only through settle() and
// its token). components-section-late-*.test.tsx each run one operation's 16
// rows, so workers run them side by side. The section renders over the
// built-in libraries alone, and holds and idle() order the answers, with no
// clock or polling.
import { act, screen } from "@testing-library/react";
import { expect } from "vitest";
import { packsOkSample } from "../contract/packs";
import { BUILTIN_PACKS } from "./engine";
import { LIBRARIES_PATH } from "./paths";
import {
  button,
  chooseFiles,
  choosePlugin,
  click,
  hold,
  idle,
  installedPacks,
  open,
  packText,
  plugin,
  PROVIDERS,
  published,
  radio,
  seededService,
} from "./components-section.fixture";

/** The built-in libraries, Core and Interactive on. */
const builtIns = () => seededService(BUILTIN_PACKS, { [LIBRARIES_PATH]: ["core", "interactive"] });

// Every late answer against every newer choice, in both completion orders
// (the token rule's table). Each row starts an operation and holds its
// answer, then makes a newer choice through enabled controls only. In
// "newer first" that choice settles before the old answer is released; in
// "late first" its own last call is held, the old answer arrives, and then
// the newer one. The open panel (its markup, the chosen plugin, the focused
// element, how many panels are open) must be exactly as it was before the
// old answer, and the newer answer must still show. Only an Add's install
// may land: the library is installed, and the list shows it once it reads
// again.
//
// Excluded, because their controls are disabled (each row asserts so and
// goes through the source radio instead): picking or re-checking a plugin
// directly while a check or an add runs (Plugin, Check and Add library are
// disabled while busy), and while the plugin list is out (there is no
// Plugin select or Check yet).
export type Op = "file read" | "plugin list" | "Check" | "Add";
type Newer = "switch source" | "pick another plugin" | "re-check" | "close and reopen";
type Outcome = "ok" | "error";
type Order = "newer first" | "late first";
const NAMED: Record<string, string> = {
  "file read|pick another plugin|ok": " (Designer: a file's review enabled Add under Zeta)",
  "plugin list|pick another plugin|ok": " (Designer, and Reviewer 2 F1: a late list moved the picker off Zeta)",
  "Check|pick another plugin|ok": " (Designer: a late check cleared Zeta's review)",
  "Check|re-check|ok": " (Reviewer 2 F2: the older check answered after the newer)",
  "Add|close and reopen|ok": " (Designer: an old panel's Add closed the new panel)",
};
export const OPS: readonly Op[] = ["file read", "plugin list", "Check", "Add"];
const NEWER: Newer[] = ["switch source", "pick another plugin", "re-check", "close and reopen"];
const OUTCOMES: Outcome[] = ["ok", "error"];
const ORDERS: Order[] = ["newer first", "late first"];
/** The 16 rows for one operation in flight: [title, op, newer, outcome, order]. */
export const lateAnswerRows = (op: Op) =>
  NEWER.flatMap((newer) =>
    OUTCOMES.flatMap((outcome) =>
      ORDERS.map((order) => [`${op} × ${newer} × ${outcome} × ${order}${(order === "newer first" && NAMED[`${op}|${newer}|${outcome}`]) || ""}`, op, newer, outcome, order] as const),
    ),
  );
const look = () => {
  const panels = document.querySelectorAll<HTMLElement>("[data-gnx-manager-panel]");
  return { panels: panels.length, markup: panels[0]?.outerHTML ?? null, plugin: panels[0]?.querySelector("select")?.value ?? null, focus: document.activeElement };
};

/** One row: start `op`, make the `newer` choice, release the old answer in `order`, and check the open panel. */
export async function lateAnswer(_title: string, op: Op, newer: Newer, outcome: Outcome, order: Order): Promise<void> {
  let late = false;
  const view = await open(builtIns(), {
    // The held listing answers a different set when released, so applying it would show.
    published: async () => (late ? [published("acme-reports", "Acme Reports")] : PROVIDERS()),
    // Zeta offers a library of its own, so its review does not depend on an old Add's install.
    packs: async (pluginId) => (pluginId === "zeta" ? { ...packsOkSample(), packs: [JSON.parse(packText("acme.extra"))] } : packsOkSample()),
  });
  const before = view.genui.read().catalog.revision;
  const how = outcome === "ok" ? "answer" : "fail";
  // Only after an accepted old Add does a newer check of the same library answer differently.
  const installedFirst = op === "Add" && outcome === "ok" && order === "late first" && newer === "re-check";

  // The newer choice's own last call: answered at once, or held in "late first".
  let newerRelease: (() => Promise<void>) | null = null;
  let ends: "review" | "list" = "review";
  const last = (method: string) => {
    if (order === "late first") newerRelease = hold(method);
  };
  const listed = async () => {
    await idle();
    expect(plugin().options.length).toBe(2);
  };
  const reviewed = async () => {
    await idle();
    expect(screen.getByText(/new, revision 1/)).toBeTruthy();
  };
  const toPlugin = async () => {
    await click(radio("An installed plugin"));
    await listed();
  };
  const checked = async () => {
    last("genui.import.preview");
    await click(button("Check"));
    if (order === "newer first") await reviewed();
  };
  const fileChecked = async () => {
    last("genui.import.preview");
    await chooseFiles({ name: "now.json", text: async () => packText("acme.extra") });
    if (order === "newer first") await reviewed();
    else {
      await idle();
      expect(view.calls.filter((c) => c === "genui.import.preview").length).toBeGreaterThan(0);
    }
  };
  /** The direct controls are off while the operation runs, so the newer choice goes through the source radio. */
  const directOff = () => {
    if (op === "plugin list") {
      expect(screen.queryByLabelText("Plugin")).toBeNull();
      expect(screen.queryByRole("button", { name: "Check" })).toBeNull();
    } else {
      expect(plugin().disabled).toBe(true);
      expect(button("Check").disabled).toBe(true);
      expect(button("Add library").disabled).toBe(true);
    }
  };

  let release: () => Promise<void>;
  await click(button("Add library…"));
  if (op === "file read") {
    let answer!: () => void;
    const text = new Promise<string>((resolve, reject) => (answer = () => (outcome === "ok" ? resolve(packText()) : reject(new Error("unreadable")))));
    await chooseFiles({ name: "late.json", text: () => text });
    release = () => act(async () => answer());
  } else if (op === "plugin list") {
    release = hold("genui.import.providers", how);
    await click(radio("An installed plugin"));
  } else {
    await toPlugin();
    if (op === "Check") {
      release = hold("genui.import.preview", how);
      await click(button("Check"));
    } else {
      await click(button("Check"));
      await reviewed();
      release = hold("genui.import.commit", how);
      await click(button("Add library"));
    }
  }

  const onFiles = op === "file read";
  if (newer === "switch source") {
    if (onFiles) {
      ends = "list";
      last("genui.import.providers");
      await click(radio("An installed plugin"));
      if (order === "newer first") await listed();
    } else {
      await click(radio("Files"));
      await fileChecked();
    }
  } else if (newer === "pick another plugin" || newer === "re-check") {
    if (newer === "re-check" && onFiles) await fileChecked();
    else {
      if (!onFiles) {
        directOff();
        await click(radio("Files"));
      }
      await toPlugin();
      if (newer === "pick another plugin") choosePlugin("zeta");
      await checked();
    }
  } else {
    await click(button("Cancel"));
    await click(button("Add library…"));
    await toPlugin();
    choosePlugin("zeta");
    await checked();
  }

  const settled = look();
  expect(settled.panels).toBe(1);
  late = op === "plugin list";
  await release();
  late = false;
  await idle();
  expect(look()).toEqual(settled);

  if (order === "late first") {
    await newerRelease!();
    if (ends === "list") await listed();
    else if (installedFirst) {
      await idle();
      expect(screen.queryByText("Checking…")).toBeNull();
    } else await reviewed();
  }
  // The newer choice holds: its review enables Add for what is on screen.
  if (installedFirst) {
    expect(look().panels).toBe(1);
    expect(plugin().value).toBe(settled.plugin);
  } else if (ends === "review") {
    expect(button("Add library").disabled).toBe(false);
    if (newer === "pick another plugin" || newer === "close and reopen") expect(plugin().value).toBe("zeta");
  } else {
    expect(plugin().options.length).toBe(2);
  }
  const now = look();
  if (op === "Add" && outcome === "ok") {
    expect(installedPacks(view.genui)).toContain("acme.reports");
    await act(() => view.flush());
    expect(screen.getAllByText("Acme reports").length).toBeGreaterThan(0);
    // The reopened (or still open) panel keeps its choice and keyboard focus.
    expect(look()).toEqual(now);
  } else {
    expect(view.genui.read().catalog.revision).toBe(before);
  }
}
