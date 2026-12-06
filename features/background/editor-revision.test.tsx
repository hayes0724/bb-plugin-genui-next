// @vitest-environment jsdom
// The editor's checked saves against the real appearance store: the editor's
// RPC is forwarded to a whole plugin on a fake host, and each test holds,
// drops or interleaves replies to write one interleaving out. Each asserts
// what the server committed and what the control shows.
import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";
import { loadPluginApp, renderSlot } from "@get-bb/plugin-sdk/testing/app";
import { act, cleanup, fireEvent } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import plugin from "../../server";
import { openAppearanceStore } from "../appearance/server";
import { CONFLICT_NOTE, SLIDER_DEBOUNCE_MS } from "./editor";
import type { Snapshot, UpdateSettingsReply } from "./model";
import { mp4 } from "./test-helpers";

type Host = ReturnType<typeof createFakePluginHost>;
type Forward = () => Promise<unknown>;
type Intercept = (input: Record<string, unknown>, forward: Forward) => Promise<unknown>;

const hosts: Host[] = [];
beforeEach(() => {
  vi.spyOn(HTMLMediaElement.prototype, "play").mockResolvedValue(undefined);
  vi.spyOn(HTMLMediaElement.prototype, "load").mockImplementation(() => {});
});
afterEach(async () => {
  cleanup();
  vi.restoreAllMocks();
  await Promise.all(hosts.splice(0).map((host) => host.harness.lifecycle.dispose()));
});

const METHODS = ["get", "updateSettings", "setActive", "rename", "remove", "addFromUrl", "reset", "beginUpload", "appendChunk", "finishUpload"];

/** A plugin on a fake host, and RPC handlers for the editor that forward to it. */
async function backend() {
  const host = createFakePluginHost({ pluginId: "genui-next" });
  hosts.push(host);
  await plugin(host.bb);
  const intercept: Partial<Record<string, Intercept>> = {};
  const sent: Array<{ method: string; input: Record<string, unknown> }> = [];
  const call = (method: string, input: unknown) => host.harness.behavior.callRpc(`background.${method}`, input);
  const handlers = Object.fromEntries(
    METHODS.map((method) => [
      `background.${method}`,
      (input: Record<string, unknown>) => {
        sent.push({ method, input });
        const forward = () => call(method, input ?? null);
        const hook = intercept[method];
        return hook === undefined ? forward() : hook(input, forward);
      },
    ]),
  );
  const read = () => call("get", null) as Promise<Snapshot>;
  return { host, handlers, intercept, sent, call, read, saves: () => sent.filter((entry) => entry.method === "updateSettings") };
}

type Backend = Awaited<ReturnType<typeof backend>>;

/** A promise and its release. */
function gate() {
  let open: () => void = () => {};
  const promise = new Promise<void>((resolve) => { open = resolve; });
  return { promise, open };
}

async function editor(server: Backend) {
  const app = await loadPluginApp(() => import("../../app"));
  const section = app.settingsSections.find((registration) => registration.id === "background")!;
  const slot = renderSlot(section, {}, { rpc: server.handlers as never, realtimeConnectionState: "connected" });
  await slot.findByText(/Library/);
  return slot;
}

type Slot = Awaited<ReturnType<typeof editor>>;

const settle = () => act(async () => { await new Promise<void>((resolve) => setTimeout(resolve, 0)); });
const debounce = () => act(async () => { await new Promise((resolve) => setTimeout(resolve, SLIDER_DEBOUNCE_MS + 30)); });
const slider = (slot: Slot, name: string) => slot.getByRole("slider", { name }) as HTMLInputElement;
const drag = (slot: Slot, name: string, value: number) => fireEvent.change(slider(slot, name), { target: { value: String(value) } });
const notes = (slot: Slot) => slot.queryAllByText(CONFLICT_NOTE);

/** Another window's save, through the CLI: a blind write. */
async function elsewhere(server: Backend, key: string, value: string) {
  const result = await server.host.harness.behavior.runCli(["background", "set", key, value]);
  expect(result.exitCode).toBe(0);
}

/** Holds the next save on its way to the server until released; it is already sent, with its basis. */
function holdNextSave(server: Backend) {
  const arrive = gate();
  server.intercept.updateSettings = async (_input, forward) => {
    delete server.intercept.updateSettings;
    await arrive.promise;
    return forward();
  };
  return async () => {
    await act(async () => arrive.open());
    await settle();
    await settle();
  };
}

/** Tells the editor, as the server would. */
async function signal(slot: Slot, server: Backend) {
  const { seq, epoch } = await server.read();
  await slot.behavior.emitRealtime("background:changed", { seq, epoch });
  await settle();
}

/** A theme publishing its preset, as the next slice will: claim, then publish. */
function publishTheme(server: Backend, identity: string, preset: Record<string, unknown>) {
  const store = openAppearanceStore(server.host.bb);
  const { generation, expected } = store.claim(identity);
  const outcome = store.publishPreset({ generation, expected, activation: { identity }, preset });
  expect(outcome.ok).toBe(true);
}

describe("editor: checked saves", () => {
  it("shows no control before the first snapshot, since a save needs the revision it shows", async () => {
    const server = await backend();
    const first = gate();
    server.intercept.get = async (_input, forward) => {
      await first.promise;
      return forward();
    };
    const app = await loadPluginApp(() => import("../../app"));
    const section = app.settingsSections.find((registration) => registration.id === "background")!;
    const slot = renderSlot(section, {}, { rpc: server.handlers as never, realtimeConnectionState: "connected" });
    await settle();
    expect(slot.queryAllByRole("slider")).toEqual([]);
    expect(slot.queryAllByRole("checkbox")).toEqual([]);
    expect(slot.queryAllByRole("radio")).toEqual([]);
    expect(slot.queryByRole("button", { name: "Reset to defaults" })).toBeNull();
    await act(async () => first.open());
    expect(await slot.findByRole("slider", { name: "Glass" })).toBeTruthy();
  });

  it("sends the first save with the revision the control showed, and does not read again after it", async () => {
    const server = await backend();
    const slot = await editor(server);
    const shown = await server.read();
    const reads = server.sent.filter((entry) => entry.method === "get").length;
    drag(slot, "Glass", 0.3);
    await debounce();
    expect(server.saves()).toEqual([
      { method: "updateSettings", input: { glass: 0.3, expected: { epoch: shown.epoch, revision: shown.revision } } },
    ]);
    expect(server.sent.filter((entry) => entry.method === "get")).toHaveLength(reads);
    expect((await server.read()).settings.glass).toBe(0.3);
    expect(slider(slot, "Glass").value).toBe("0.3");
  });

  it("5: a chained drag never conflicts with its own earlier saves", async () => {
    const server = await backend();
    const slot = await editor(server);
    const hold = gate();
    let replies = 0;
    server.intercept.updateSettings = async (_input, forward) => {
      const reply = (await forward()) as UpdateSettingsReply;
      replies += 1;
      if (replies === 1) await hold.promise;
      return reply;
    };
    drag(slot, "Glass", 0.2);
    await debounce();
    drag(slot, "Glass", 0.4);
    await debounce();
    expect(server.saves()).toHaveLength(1); // the second waits for the first's reply
    const firstCommit = await server.read();
    await act(async () => hold.open());
    await settle();
    await settle();
    expect(server.saves()).toHaveLength(2);
    expect(server.saves()[1]!.input).toEqual({
      glass: 0.4,
      expected: { epoch: firstCommit.epoch, revision: firstCommit.revision },
    });
    expect((await server.read()).settings.glass).toBe(0.4);
    expect(slider(slot, "Glass").value).toBe("0.4");
    expect(notes(slot)).toEqual([]);
  });

  it("5: a lost reply whose save committed is followed by one re-send, not a conflict note", async () => {
    const server = await backend();
    const slot = await editor(server);
    const hold = gate();
    let calls = 0;
    server.intercept.updateSettings = async (_input, forward) => {
      calls += 1;
      if (calls !== 1) return forward();
      await forward(); // committed on the server
      await hold.promise;
      throw new Error("The connection was lost.");
    };
    drag(slot, "Glass", 0.2);
    await debounce();
    drag(slot, "Glass", 0.6);
    await debounce();
    await act(async () => hold.open());
    for (let index = 0; index < 4; index += 1) await settle();

    const saves = server.saves();
    expect(saves.map((save) => save.input.glass)).toEqual([0.2, 0.6, 0.6]);
    expect(saves[1]!.input.expected).toEqual(saves[0]!.input.expected); // the failed save's own basis
    expect((await server.read()).settings.glass).toBe(0.6);
    expect(slider(slot, "Glass").value).toBe("0.6");
    expect(notes(slot)).toEqual([]);
  });

  /**
   * Scripts the editor's saves in order: "ok" forwards; "lost" commits on the
   * server, then fails once released, as a reply lost on the wire. `reached(n)`
   * resolves when save n (from 1) is being held.
   */
  function scriptSaves(server: Backend, script: Array<"ok" | "lost">) {
    const holds = script.map(() => gate());
    const arrivals = script.map(() => gate());
    let calls = 0;
    server.intercept.updateSettings = async (_input, forward) => {
      const index = calls;
      calls += 1;
      const reply = await forward();
      if (script[index] !== "lost") return reply;
      arrivals[index]!.open();
      await holds[index]!.promise;
      throw new Error("The connection was lost.");
    };
    return {
      release: async (save: number) => {
        await act(async () => holds[save - 1]!.open());
        for (let index = 0; index < 4; index += 1) await settle();
      },
      reached: (save: number) => act(async () => arrivals[save - 1]!.promise),
    };
  }

  it("5, lost reply: another window's write of the same leaf since then is a conflict, not a re-send", async () => {
    const server = await backend();
    const slot = await editor(server);
    const saves = scriptSaves(server, ["lost", "ok", "ok"]);
    drag(slot, "Glass", 0.2);
    await debounce();
    await saves.reached(1);
    drag(slot, "Glass", 0.6); // waits for the first save's reply
    await debounce();
    await elsewhere(server, "glass", "0.8");
    await saves.release(1);

    expect(server.saves().map((save) => save.input.glass)).toEqual([0.2, 0.6]);
    expect((await server.read()).settings.glass).toBe(0.8);
    expect(slider(slot, "Glass").value).toBe("0.8");
    expect(notes(slot)).toHaveLength(1);
  });

  for (const [label, change] of [
    ["a theme change", (server: Backend) => publishTheme(server, "themes:dusk", { "background.opacity": 0.5 })],
    ["a server restart", (server: Backend) => openAppearanceStore(server.host.bb).start()],
  ] as const) {
    it(`5, lost reply: ${label} since then is a conflict, not a re-send, though the value is the editor's own`, async () => {
      const server = await backend();
      const slot = await editor(server);
      const saves = scriptSaves(server, ["lost", "ok", "ok"]);
      drag(slot, "Glass", 0.2);
      await debounce();
      await saves.reached(1);
      drag(slot, "Glass", 0.6);
      await debounce();
      change(server); // glass still resolves to the lost save's 0.2
      await saves.release(1);

      expect(server.saves().map((save) => save.input.glass)).toEqual([0.2, 0.6]);
      expect((await server.read()).settings.glass).toBe(0.2);
      expect(slider(slot, "Glass").value).toBe("0.2");
      expect(notes(slot)).toHaveLength(1);
    });
  }

  it("5, lost reply: two lost replies in one run re-send once, then show the note", async () => {
    const server = await backend();
    const slot = await editor(server);
    const saves = scriptSaves(server, ["lost", "ok", "lost", "ok", "ok"]);
    drag(slot, "Glass", 0.2);
    await debounce();
    await saves.reached(1);
    drag(slot, "Glass", 0.4);
    await debounce();
    await saves.release(1); // 0.4 conflicts with the editor's own 0.2 and is re-sent once
    await saves.reached(3); // the re-send commits, and its reply is lost too
    drag(slot, "Glass", 0.6);
    await debounce();
    await saves.release(3);

    expect(server.saves().map((save) => save.input.glass)).toEqual([0.2, 0.4, 0.4, 0.6]);
    expect((await server.read()).settings.glass).toBe(0.4);
    expect(slider(slot, "Glass").value).toBe("0.4");
    expect(notes(slot)).toHaveLength(1);
  });

  it("5a: another window's save of the same leaf behind a draft conflicts: its value and the note show", async () => {
    const server = await backend();
    const slot = await editor(server);
    const basis = await server.read();
    const arrive = holdNextSave(server);
    drag(slot, "Glass", 0.3);
    await debounce(); // sent, not yet at the server
    await elsewhere(server, "glass", "0.8");
    await signal(slot, server); // the editor re-reads, but the control keeps the draft
    expect(slider(slot, "Glass").value).toBe("0.3");
    await arrive();
    expect(server.saves()[0]!.input.expected).toEqual({ epoch: basis.epoch, revision: basis.revision });
    expect((await server.read()).settings.glass).toBe(0.8);
    expect(slider(slot, "Glass").value).toBe("0.8");
    expect(notes(slot)).toHaveLength(1);

    // Editing the leaf again starts a new run from what it shows, and clears the note.
    drag(slot, "Glass", 0.5);
    expect(notes(slot)).toEqual([]);
    await debounce();
    await settle();
    expect((await server.read()).settings.glass).toBe(0.5);
  });

  it("5b: another window's save of a different leaf merges", async () => {
    const server = await backend();
    const slot = await editor(server);
    const basis = await server.read();
    const arrive = holdNextSave(server);
    drag(slot, "Glass", 0.3);
    await debounce();
    await elsewhere(server, "opacity", "0.5");
    await signal(slot, server);
    await arrive();
    expect(server.saves()[0]!.input.expected).toEqual({ epoch: basis.epoch, revision: basis.revision });
    expect((await server.read()).settings).toMatchObject({ glass: 0.3, opacity: 0.5 });
    expect(slider(slot, "Glass").value).toBe("0.3");
    expect(slider(slot, "Opacity").value).toBe("0.5");
    expect(notes(slot)).toEqual([]);
  });

  it("12a: a save based on a revision from before a theme change conflicts and shows the theme's value", async () => {
    const server = await backend();
    const slot = await editor(server);
    drag(slot, "Glass", 0.3);
    publishTheme(server, "themes:dusk", { "background.glass": 0.9 });
    await debounce();
    await settle();
    expect((await server.read()).settings.glass).toBe(0.9);
    expect(slider(slot, "Glass").value).toBe("0.9");
    expect(notes(slot)).toHaveLength(1);
  });

  it("a drag spanning a theme switch: the first save is carried, the next conflicts and shows the carried value", async () => {
    const server = await backend();
    publishTheme(server, "themes:dawn", { "background.glass": 0.1 });
    const slot = await editor(server);
    const store = openAppearanceStore(server.host.bb);
    const { generation, expected } = store.claim("themes:dusk");
    const hold = gate();
    let replies = 0;
    server.intercept.updateSettings = async (_input, forward) => {
      const reply = await forward();
      replies += 1;
      if (replies === 1) await hold.promise;
      return reply;
    };
    drag(slot, "Glass", 0.3);
    await debounce(); // the first save commits after the claim
    drag(slot, "Glass", 0.5); // waits for the first reply
    await debounce();
    expect(store.publishPreset({ generation, expected, activation: { identity: "themes:dusk" }, preset: { "background.glass": 0.9 } }).ok).toBe(true);
    await act(async () => hold.open());
    for (let index = 0; index < 3; index += 1) await settle();

    expect(server.saves().map((save) => save.input.glass)).toEqual([0.3, 0.5]);
    expect((await server.read()).settings.glass).toBe(0.3);
    expect(slider(slot, "Glass").value).toBe("0.3");
    expect(notes(slot)).toHaveLength(1);
  });

  it("a basis from before a server restart conflicts and shows the current value", async () => {
    const server = await backend();
    const slot = await editor(server);
    drag(slot, "Glass", 0.3);
    openAppearanceStore(server.host.bb).start(); // what a restart does to the head
    await debounce();
    await settle();
    expect((await server.read()).settings.glass).toBe(0);
    expect(slider(slot, "Glass").value).toBe("0");
    expect(notes(slot)).toHaveLength(1);
  });

  it("removing the selected entry shows No background, not a fallback with Retry", async () => {
    const server = await backend();
    const bytes = mp4(300);
    const { uploadId } = (await server.call("beginUpload", { name: "clip", mime: "", size: bytes.length })) as { uploadId: string };
    await server.call("appendChunk", { uploadId, index: 0, base64: bytes.toString("base64") });
    await server.call("finishUpload", { uploadId });
    const slot = await editor(server);
    expect(slot.getByText("Active: clip")).toBeTruthy();
    fireEvent.click(slot.getByRole("button", { name: "Remove clip" }));
    expect(await slot.findByText("No background")).toBeTruthy();
    expect(slot.queryByText(/fallback/i)).toBeNull();
    expect(slot.queryByRole("button", { name: /retry/i })).toBeNull();
    // The reference stays in its layer; only the resolution changed.
    const view = openAppearanceStore(server.host.bb).read();
    expect(view.sources["background.media"]).toBe("fallback");
  });
});
