// Test-only: the settings round-trip harness. A feature registers a fixture
// for its settings group (features/settings.fixtures.ts); features/settings.test.tsx
// then drives every leaf through the whole plugin on a fake host and through
// the feature's real settings detail view. Not imported by the plugin bundles.
//
// Editors meet one convention so this harness can drive any of them. Each leaf
// has one field marked `data-gnx-leaf="<path>"` that shows the descriptor's
// label, holds the control and, when the descriptor has a hint, shows it in an
// element marked `data-gnx-leaf-hint`. A boolean is a checkbox whose name
// starts with the label, a choice is a radiogroup named by the label with one
// radio per choice label in order, a number is a slider named by the label
// with the descriptor's min, max and step, and a family is a combobox named by
// the label whose text is the family, empty for null, committed on blur.
//
// Each fixture also gives a surface table: for every leaf, the elements that
// consume it and what each shows at the default and at the sample, read from
// the effective result (features/contract/surface.ts), so a write that is
// stored but never reaches its surface fails.
import { act, fireEvent, waitFor, within } from "@testing-library/react";
import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";
import { loadPluginApp, renderSlot } from "@get-bb/plugin-sdk/testing/app";
import { expect } from "vitest";
import plugin from "../../server";
import type { AnySettingsGroup, Leaf, SettingsValues } from "./descriptor";
import { describeReading, readSurface, type SurfaceReading } from "./surface";
import { detailSection } from "../app";

export type SettingsHost = ReturnType<typeof createFakePluginHost>;
export type SettingsSlot = ReturnType<typeof renderSlot>;

export interface SettingsFixture<G extends AnySettingsGroup = AnySettingsGroup> {
  group: G;
  /** One valid value per leaf that differs from its default and sits on its control's step. */
  samples: SettingsValues<G>;
  /** The group's stored values, read over the feature's RPC. */
  read(host: SettingsHost): Promise<Record<string, unknown>>;
  /** The group's stored values, read through the feature's CLI. */
  readCli(host: SettingsHost): Promise<Record<string, unknown>>;
  /** Writes a patch through the feature's settings RPC; rejects what the feature refuses. */
  apply(host: SettingsHost, patch: Record<string, unknown>): Promise<void>;
  /** The leaves' consuming surfaces (each descriptor's `surface`), rendered from the host's stored state. */
  surface: SettingsSurface<G>;
}

export interface SettingsSurface<G extends AnySettingsGroup = AnySettingsGroup> {
  /**
   * Renders whatever consumes the group's settings (the real consuming
   * elements, over the host's RPC) and waits until it has applied them. The
   * mount stays up across writes, so a test sees a write reach a surface that
   * is already on screen.
   */
  render(host: SettingsHost): Promise<SurfaceMount>;
  /**
   * The surface table: per leaf, the consuming elements and what each shows at
   * the default and at the sample. Every reading is taken by readSurface
   * (features/contract/surface.ts) from the consumer's effective result.
   */
  readings: { readonly [K in keyof SettingsValues<G>]: readonly SurfaceReading[] };
}

export interface SurfaceMount {
  /** Delivers the server's realtime signals published since the last update, as BB would. */
  update(): Promise<void>;
  dispose(): Promise<void>;
}

/**
 * Delivers to `slot` each realtime signal the host has published and the slot
 * has not had yet, in order. The fake host records what the server publishes;
 * a rendered slot only sees what is emitted to it.
 */
export function realtimeBridge(host: SettingsHost, slot: SettingsSlot): () => Promise<void> {
  let delivered = host.harness.inspection.realtimeSignals.length;
  return async () => {
    const signals = host.harness.inspection.realtimeSignals.slice(delivered);
    delivered += signals.length;
    for (const signal of signals) await slot.behavior.emitRealtime(signal.channel, signal.payload);
  };
}

/** Waits until every reading shows its value for `state`, then asserts them all at once. */
export async function expectReadings(readings: readonly SurfaceReading[], state: "atDefault" | "atSample"): Promise<void> {
  const actual = () => readings.map((reading) => [describeReading(reading), readSurface(reading)]);
  const expected = readings.map((reading) => [describeReading(reading), reading[state]]);
  try {
    await waitFor(() => expect(actual()).toEqual(expected), { timeout: 5000 });
  } catch {
    const rows = actual().map(([name, value], index) => `  ${name}: ${JSON.stringify(value)}, expected ${JSON.stringify(expected[index]![1])}`);
    throw new Error(`the surface does not show ${state}:\n${rows.join("\n")}`);
  }
}

/** Types a fixture against its group, so a leaf without a sample is a compile error. */
export function defineSettingsFixture<G extends AnySettingsGroup>(fixture: SettingsFixture<G>): SettingsFixture<G> {
  return fixture;
}

/** Every fixture's samples by leaf path. */
export function samplesByPath(fixtures: readonly SettingsFixture[]): Record<string, unknown> {
  return Object.fromEntries(
    fixtures.flatMap((fixture) =>
      fixture.group.list.map((leaf) => [leaf.path, (fixture.samples as Record<string, unknown>)[leaf.key]] as const),
    ),
  );
}

/** The whole plugin (root server.ts) on a fresh fake host. */
export async function loadSettingsHost(): Promise<SettingsHost> {
  const host = createFakePluginHost({ pluginId: "genui-next" });
  await plugin(host.bb);
  return host;
}

/** Reloads the plugin onto the same database, as BB does after an update or restart. */
export function reloadSettingsHost(host: SettingsHost): Promise<SettingsHost> {
  return host.harness.lifecycle.reload(plugin);
}

/** Renders the group's settings detail view, backed by the host's real RPC handlers, once its controls show. */
export async function renderSettingsEditor(host: SettingsHost, group: AnySettingsGroup): Promise<SettingsSlot> {
  const app = await loadPluginApp(() => import("../../app"));
  const section = detailSection(group.editor);
  expect(section, `a settings detail view with id "${group.editor}"`).toBeDefined();
  const rpc = Object.fromEntries(
    host.harness.registrations.rpcMethods.map((method) => [
      method,
      (input: unknown) => host.harness.behavior.callRpc(method, input),
    ]),
  );
  const slot = renderSlot(section!, {}, { rpc: rpc as never });
  await waitFor(() => control(slot, group.list[0]!));
  return slot;
}

/** The leaf's one field in the editor. */
function field(slot: SettingsSlot, leaf: Leaf): HTMLElement {
  const fields = slot.container.querySelectorAll<HTMLElement>(`[data-gnx-leaf="${leaf.path}"]`);
  if (fields.length !== 1) throw new Error(`${leaf.path}: expected one field, found ${fields.length}`);
  return fields[0]!;
}

function control(slot: SettingsSlot, leaf: Leaf): HTMLElement {
  const scope = within(field(slot, leaf));
  switch (leaf.kind) {
    case "boolean":
      return scope.getByRole("checkbox", { name: (name) => name.startsWith(leaf.label) });
    case "choice":
      return scope.getByRole("radiogroup", { name: leaf.label });
    case "number":
      return scope.getByRole("slider", { name: leaf.label });
    case "family":
      return scope.getByRole("combobox", { name: leaf.label });
  }
}

/** Asserts the leaf's field shows the descriptor's label, hint, choices or bounds. */
export function expectLeafControl(slot: SettingsSlot, leaf: Leaf): void {
  const element = control(slot, leaf);
  const box = field(slot, leaf);
  expect(within(box).getAllByText(leaf.label, { exact: true }).length, `${leaf.path}: label`).toBeGreaterThan(0);
  const hints = [...box.querySelectorAll("[data-gnx-leaf-hint]")].map((hint) => hint.textContent);
  expect(hints, `${leaf.path}: hint`).toEqual(leaf.hint === undefined ? [] : [leaf.hint]);
  switch (leaf.kind) {
    case "boolean":
      break;
    case "choice":
      expect(
        within(element).getAllByRole("radio").map((radio) => radio.textContent),
        `${leaf.path}: choices`,
      ).toEqual(leaf.choices.map((choice) => choice.label));
      break;
    case "number": {
      const input = element as HTMLInputElement;
      expect([input.min, input.max, input.step].map(Number), `${leaf.path}: min, max, step`).toEqual([
        leaf.min,
        leaf.max,
        leaf.step,
      ]);
      break;
    }
    case "family":
      break;
  }
}

/** The value the leaf's control shows. */
export function readLeafInEditor(slot: SettingsSlot, leaf: Leaf): unknown {
  const element = control(slot, leaf);
  switch (leaf.kind) {
    case "boolean":
      return element.getAttribute("aria-checked") === "true";
    case "choice": {
      const checked = within(element)
        .getAllByRole("radio")
        .filter((radio) => radio.getAttribute("aria-checked") === "true");
      expect(checked, `${leaf.path}: one checked choice`).toHaveLength(1);
      return leaf.choices.find((choice) => choice.label === checked[0]!.textContent)?.value;
    }
    case "number":
      return Number((element as HTMLInputElement).value);
    case "family": {
      const text = (element as HTMLInputElement).value;
      return text === "" ? null : text;
    }
  }
}

/** Sets the leaf's control to `value` as a person would, then waits until `readStored` returns it. */
export async function writeLeafInEditor(
  slot: SettingsSlot,
  leaf: Leaf,
  value: unknown,
  readStored: () => Promise<unknown>,
): Promise<void> {
  const element = control(slot, leaf);
  await act(async () => {
    switch (leaf.kind) {
      case "boolean":
        if ((element.getAttribute("aria-checked") === "true") !== value) fireEvent.click(element);
        break;
      case "choice": {
        const choice = leaf.choices.find((candidate) => candidate.value === value);
        expect(choice, `${leaf.path}: a choice for ${String(value)}`).toBeDefined();
        fireEvent.click(within(element).getByRole("radio", { name: choice!.label }));
        break;
      }
      case "number":
        fireEvent.change(element, { target: { value: String(value) } });
        break;
      case "family":
        fireEvent.change(element, { target: { value: value === null ? "" : String(value) } });
        fireEvent.blur(element);
        break;
    }
  });
  await waitFor(async () => expect(await readStored()).toEqual(value), { timeout: 5000 });
}
