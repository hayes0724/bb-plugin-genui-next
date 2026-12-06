// Test-only: the settings round-trip harness. A feature registers a fixture
// for its settings group (features/settings.fixtures.ts); features/settings.test.tsx
// then drives every leaf through the whole plugin on a fake host and through
// the feature's real settings section. Not imported by the plugin bundles.
//
// Editors meet one convention so this harness can drive any of them. Each leaf
// has one field marked `data-gnx-leaf="<path>"` that shows the descriptor's
// label, holds the control and, when the descriptor has a hint, shows it in an
// element marked `data-gnx-leaf-hint`. A boolean is a checkbox whose name
// starts with the label, a choice is a radiogroup named by the label with one
// radio per choice label in order, and a number is a slider named by the label
// with the descriptor's min, max and step.
//
// Each fixture also names how to observe every leaf on the surface that
// consumes it, so a write that is stored but never reaches its surface fails.
import { act, fireEvent, waitFor, within } from "@testing-library/react";
import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";
import { loadPluginApp, renderSlot } from "@get-bb/plugin-sdk/testing/app";
import { expect } from "vitest";
import plugin from "../../server";
import type { AnySettingsGroup, Leaf, SettingsValues } from "./descriptor";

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
  /** Renders whatever consumes the group's settings over the host's RPC, once it has applied them; returns a disposer. */
  render(host: SettingsHost): Promise<() => void | Promise<void>>;
  /** Per leaf: the value the rendered surface shows for it, read from the DOM. */
  probes: { readonly [K in keyof SettingsValues<G>]: () => unknown };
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

/** Renders the group's settings section, backed by the host's real RPC handlers, once its controls show. */
export async function renderSettingsEditor(host: SettingsHost, group: AnySettingsGroup): Promise<SettingsSlot> {
  const app = await loadPluginApp(() => import("../../app"));
  const section = app.settingsSections.find((registration) => registration.id === group.editor);
  expect(section, `a settings section with id "${group.editor}"`).toBeDefined();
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
  }
}

/** Renders the group's surface over the host, reads one leaf's probe, then disposes. */
export async function observeSurface(fixture: SettingsFixture, host: SettingsHost, key: string): Promise<unknown> {
  const dispose = await fixture.surface.render(host);
  try {
    return (fixture.surface.probes as Record<string, () => unknown>)[key]!();
  } finally {
    await dispose();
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
    }
  });
  await waitFor(async () => expect(await readStored()).toEqual(value), { timeout: 5000 });
}
