// The harness for Settings → Generative UI → Components test files: a real
// store and service on an in-memory database, the section rendered in the
// SDK's fake host with RPCs answered by that service, holds that delay one
// call, and the Add library helpers. Each file calls resetHarness in a
// beforeEach and closeHarness in an afterEach.
import Database from "better-sqlite3";
import { act, cleanup, fireEvent, screen } from "@testing-library/react";
import { loadPluginApp, renderSlot, type RenderedSlot } from "@get-bb/plugin-sdk/testing/app";
import { vi } from "vitest";
import { APPEARANCE_CHANGED_CHANNEL, type ChangeSignal } from "../appearance/model";
import { appearanceFamilies, appearancePaths } from "../appearance/paths";
import { createAppearanceStore } from "../appearance/store";
import { backgroundCopy } from "../background/legacy-copy";
import { packsOkSample } from "../contract/packs";
import { MIGRATIONS } from "../migrations";
import { ComponentsSection } from "./components-section";
import { BUILTIN_PACKS } from "./engine";
import { createImporter, listProviders, type PublishedMethod } from "./import";
import { managerHandlers } from "./manager-rpc";
import { LIBRARIES_PATH } from "./paths";
import { createCatalogTable } from "./persist";
import type { PackInput } from "./schema";
import { createGenuiService, type GenuiService } from "./service";
import { envFor } from "./test-fixtures";

const opened: Database.Database[] = [];
let signals: ChangeSignal[] = [];
/** Calls to these methods wait until released (a slow server); a hold delays the next call only. */
const held = new Map<string, { promise: Promise<void>; release(): void }>();
/** Calls that are running now (not waiting on a hold). */
const running = new Set<Promise<unknown>>();

export function resetHarness(): void {
  signals = [];
  held.clear();
  running.clear();
  localStorage.clear();
}

export function closeHarness(): void {
  cleanup();
  vi.restoreAllMocks();
  opened.splice(0).forEach((db) => db.close());
}

/** A service over `installed`, with `set` written as the person's choices (the libraries among them). */
export function seededService(installed: readonly PackInput[], set: Record<string, unknown>): GenuiService {
  const db = new Database(":memory:");
  opened.push(db);
  for (const statement of MIGRATIONS) db.exec(statement);
  const table = { ...createCatalogTable({ env: envFor([...installed]), builtins: [...installed] }), builtins: [] };
  const store = createAppearanceStore(db, { paths: appearancePaths, families: appearanceFamilies, copy: backgroundCopy, catalog: table });
  store.start();
  const genui = createGenuiService(db, store, table, { publish: (signal) => void signals.push(signal as ChangeSignal) });
  const { appearance } = genui.read();
  const expected = { epoch: appearance.epoch, revision: appearance.revision };
  const shown = genui.preview({ expected, set });
  if (!shown.ok || !("preview" in shown)) throw new Error(`preview refused: ${JSON.stringify(shown)}`);
  const done = genui.write({ expected, set, preview: shown.preview });
  if (!done.ok) throw new Error(`write refused: ${JSON.stringify(done)}`);
  return genui;
}

/** The built-in libraries alone, Core and Interactive on: for rows that need no larger catalog. */
export const builtInService = (): GenuiService => seededService(BUILTIN_PACKS, { [LIBRARIES_PATH]: ["core", "interactive"] });

export interface View {
  genui: GenuiService;
  slot: RenderedSlot;
  calls: string[];
  /** Delivers the change signals the service published, as BB would. */
  flush(): Promise<void>;
}

export interface Providers {
  /** What BB's discovery lists; a throw is a failed discovery. */
  published?: () => Promise<readonly PublishedMethod[]>;
  /** A provider's packs.get answer. */
  packs?: (pluginId: string) => Promise<unknown>;
}

/** Renders the Components section over `genui`, once its totals line shows. */
export async function open(genui: GenuiService, providers: Providers = {}): Promise<View> {
  await loadPluginApp(() => import("../../app"));
  const importer = createImporter(genui, providers.packs ?? (() => Promise.reject(new Error("no providers"))));
  const calls: string[] = [];
  const json = (value: unknown) => JSON.parse(JSON.stringify(value));
  const handlers = managerHandlers(genui, new Set(["core", "interactive"])) as Record<string, (input: never) => unknown>;
  const rpc: Record<string, (input: any) => Promise<unknown>> = {
    ...Object.fromEntries(Object.entries(handlers).map(([method, run]) => [method, async (input: never) => json(run(input))])),
    "genui.import.preview": async ({ sources }) => json(await importer.preview(sources)),
    "genui.import.commit": async (input) => json(await importer.commit(input)),
    "genui.import.providers": async () => json(await listProviders(() => (providers.published ?? (async () => []))(), "genui-next")),
    "genui.custom.preview": async ({ definition, expected }) => json(genui.previewDefinition(definition, expected)),
    "genui.custom.save": async ({ definition, expected, preview }) => json(genui.saveDefinition(definition, expected, preview)),
  };
  const traced = Object.fromEntries(
    Object.entries(rpc).map(([method, run]) => [
      method,
      async (input: unknown) => {
        calls.push(method);
        const waiting = held.get(method);
        held.delete(method);
        await waiting?.promise;
        const answer = run(input);
        running.add(answer);
        void answer.finally(() => running.delete(answer)).catch(() => {});
        return answer;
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

/** Holds the next call to `method` until the returned release, which answers it or makes it fail. */
export function hold(method: string, outcome: "answer" | "fail" = "answer"): () => Promise<void> {
  let release!: () => void;
  let fail!: () => void;
  const promise = new Promise<void>((resolve, reject) => {
    release = resolve;
    fail = () => reject(new Error(`${method} failed`));
  });
  held.set(method, { promise, release });
  return async () => {
    held.delete(method);
    await act(async () => (outcome === "fail" ? fail() : release()));
  };
}

/**
 * Waits, without a clock, until nothing is left to happen: every call that is
 * not held has answered and React has applied what followed, over a few quiet
 * turns of the event loop (a released file read starts its check a few
 * promise steps later).
 */
export async function idle(): Promise<void> {
  for (let quiet = 0, turns = 0; quiet < 3; turns++) {
    if (turns > 100) throw new Error("calls kept starting");
    await act(async () => {
      await Promise.allSettled([...running]);
      await new Promise<void>((resolve) => setImmediate(resolve));
    });
    quiet = running.size === 0 ? quiet + 1 : 0;
  }
}

export const click = (el: Element) => act(async () => void fireEvent.click(el));

// ---- Add library

export const published = (pluginId: string, displayName: string): PublishedMethod => ({ pluginId, displayName, method: "packs.get" });
export const PROVIDERS = async () => [published("zeta", "Zeta Packs"), published("acme-reports", "Acme Reports"), published("genui-next", "GenUI Next")];
export const radio = (name: string) => screen.getByRole("radio", { name });
export const plugin = () => screen.getByLabelText("Plugin") as HTMLSelectElement;
export const button = (name: string) => screen.getByRole("button", { name }) as HTMLButtonElement;
export const choosePlugin = (pluginId: string) => act(() => void fireEvent.change(plugin(), { target: { value: pluginId } }));
export const chooseFiles = (...files: Array<{ name: string; text(): Promise<string> }>) =>
  act(async () => void fireEvent.change(screen.getByLabelText("Library files (JSON)"), { target: { files } }));
/** A library file: the sample's acme.reports, or another ID with no components. */
export const packText = (id = "acme.reports") =>
  JSON.stringify({ ...(packsOkSample().packs as object[])[0]!, ...(id === "acme.reports" ? {} : { id, name: "Acme extra", components: [] }) });
export const installedPacks = (genui: GenuiService) => [...genui.read().catalog.packs.keys()];
