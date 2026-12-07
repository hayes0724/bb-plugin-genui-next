// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, within } from "@testing-library/react";
import { loadPluginApp, renderSlot } from "@get-bb/plugin-sdk/testing/app";
import { ChoiceField, CONFLICT_NOTE, SLIDER_DEBOUNCE_MS, UPLOAD_ACCEPT } from "./editor";
import { MAX_CHUNK_BYTES } from "./model";
import {
  DEFAULT_SETTINGS,
  type MediaInfo,
  type Settings,
  type SettingsPatch,
  type Snapshot,
} from "./model";
import { detailSection, settingsViews } from "../app";

const ID = (letter: string) => letter.repeat(24);

/** The plugin namespaces its RPC methods by feature. Forwarders read the handler at call
 * time, so tests can still reassign `server.handlers.x` after rendering. */
function prefixed(handlers: Record<string, (input: never) => unknown>) {
  return Object.fromEntries(
    Object.keys(handlers).map((name) => [`background.${name}`, (input: never) => handlers[name]!(input)]),
  );
}

function entry(letter: string, over: Partial<MediaInfo> = {}): MediaInfo {
  return {
    id: ID(letter),
    name: `clip ${letter}`,
    kind: "video",
    mime: "video/mp4",
    size: 2 * 1024 * 1024,
    source: "url",
    sourceUrl: null,
    createdAt: 1,
    url: `/api/v1/plugins/genui-next/http/background/media?id=${ID(letter)}`,
    ...over,
  };
}

/** An in-memory stand-in for the server's RPC contract. */
function fakeServer(initial: Partial<Snapshot> = {}) {
  const state: Snapshot = {
    settings: { ...DEFAULT_SETTINGS },
    activeId: null,
    library: [],
    revision: 1,
    seq: 1,
    epoch: "epoch-1",
    ...initial,
  };
  // Like the server's seq: every answer is stamped with the commit order of
  // what it shows, so any change to the visible state (including a test
  // editing `state` directly, as another window would) moves it on.
  const visible = () => JSON.stringify([state.settings, state.activeId, state.library]);
  let stamped = visible();
  const copy = (): Snapshot => {
    if (visible() !== stamped) {
      stamped = visible();
      state.seq += 1;
      state.revision += 1;
    }
    return structuredClone(state);
  };
  const calls: Array<[string, unknown]> = [];
  const hooks: {
    addFromUrl?: (input: { url: string }) => unknown;
    updateSettings?: (patch: SettingsPatch) => unknown;
    beginUpload?: (input: { name: string; mime: string; size: number }) => unknown;
    appendChunk?: (input: { uploadId: string; index: number; base64: string }) => unknown;
    finishUpload?: (input: { uploadId: string }) => unknown;
  } = {};
  const upload = { name: "", size: 0, received: 0, chunks: [] as Buffer[] };
  const handlers = {
    get: () => {
      calls.push(["get", null]);
      return copy();
    },
    updateSettings: async ({ expected: _expected, ...patch }: SettingsPatch & { expected?: unknown }) => {
      calls.push(["updateSettings", patch]);
      await hooks.updateSettings?.(patch);
      state.settings = { ...state.settings, ...patch };
      return copy();
    },
    setActive: (input: { id: string | null }) => {
      calls.push(["setActive", input]);
      state.activeId = input.id;
      return copy();
    },
    rename: (input: { id: string; name: string }) => {
      calls.push(["rename", input]);
      const found = state.library.find((item) => item.id === input.id);
      if (found) found.name = input.name;
      return copy();
    },
    remove: (input: { id: string }) => {
      calls.push(["remove", input]);
      state.library = state.library.filter((item) => item.id !== input.id);
      if (state.activeId === input.id) state.activeId = null;
      return copy();
    },
    addFromUrl: async (input: { url: string }) => {
      calls.push(["addFromUrl", input]);
      await hooks.addFromUrl?.(input);
      const added = entry("n", { name: "added clip" });
      state.library = [added, ...state.library];
      state.activeId = added.id;
      return copy();
    },
    reset: () => {
      calls.push(["reset", null]);
      state.settings = { ...DEFAULT_SETTINGS };
      return copy();
    },
    beginUpload: async (input: { name: string; mime: string; size: number }) => {
      calls.push(["beginUpload", input]);
      await hooks.beginUpload?.(input);
      upload.name = input.name;
      upload.size = input.size;
      upload.received = 0;
      upload.chunks = [];
      return { uploadId: "u".repeat(24) };
    },
    appendChunk: async (input: { uploadId: string; index: number; base64: string }) => {
      const bytes = Buffer.from(input.base64, "base64");
      calls.push(["appendChunk", { uploadId: input.uploadId, index: input.index, length: bytes.length }]);
      await hooks.appendChunk?.(input);
      upload.chunks.push(bytes);
      upload.received += bytes.length;
      return { received: upload.received };
    },
    finishUpload: async (input: { uploadId: string }) => {
      calls.push(["finishUpload", input]);
      await hooks.finishUpload?.(input);
      const added = entry("u", { name: upload.name, size: upload.size, source: "upload" });
      state.library = [added, ...state.library];
      state.activeId = added.id;
      return copy();
    },
  };
  return { state, calls, handlers, hooks, upload, callsTo: (method: string) => calls.filter(([name]) => name === method).map(([, input]) => input) };
}

async function editor(server: ReturnType<typeof fakeServer>) {
  const app = await loadPluginApp(() => import("../../app"));
  const section = detailSection("background");
  expect(section, "the Background settings section is registered").toBeDefined();
  expect(section?.title).toBe("Background");
  const slot = renderSlot(section!, {}, { rpc: prefixed(server.handlers) as never });
  await slot.findByText(/Library/);
  return slot;
}

const settle = () => act(async () => { await new Promise<void>((resolve) => setTimeout(resolve, 0)); });
const card = (slot: ReturnType<typeof renderSlot>, name: string) =>
  slot.getByRole("listitem", { name });

let playSpy: ReturnType<typeof vi.spyOn>;
beforeEach(() => {
  playSpy = vi.spyOn(HTMLMediaElement.prototype, "play").mockResolvedValue(undefined);
  vi.spyOn(HTMLMediaElement.prototype, "load").mockImplementation(() => {});
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("registration", () => {
  it("registers the overlay and lists the Background view in the settings area", async () => {
    const app = await loadPluginApp(() => import("../../app"));
    // Other features register their own; the background's come first, as listed in features/app.ts.
    expect(app.appOverlays[0]?.id).toBe("background-sync");
    expect(settingsViews.map((view) => view.id)).toContain("background");
  });
});

describe("status and library", () => {
  it("shows the active entry's name, the library, and an Active badge", async () => {
    const server = fakeServer({ library: [entry("b"), entry("a")], activeId: ID("a") });
    const slot = await editor(server);
    expect(slot.getByText("Active: clip a")).toBeTruthy();
    expect(slot.getByText("2 of 32")).toBeTruthy();
    expect(within(card(slot, "clip a")).getByText("Active")).toBeTruthy();
    expect(within(card(slot, "clip b")).queryByText("Active")).toBeNull();
    expect(card(slot, "clip a").getAttribute("data-active")).toBe("true");
    expect(within(card(slot, "clip a")).getByText(/Video · 2\.0 MB/)).toBeTruthy();
  });

  it('says "No background" when nothing is active and invites an add on an empty library', async () => {
    const slot = await editor(fakeServer());
    expect(slot.getByText("No background")).toBeTruthy();
    expect(slot.getByText(/Nothing here yet/)).toBeTruthy();
  });

  it("labels an image entry and gives it an image preview", async () => {
    const server = fakeServer({
      library: [entry("i", { kind: "image", mime: "image/png", name: "still", size: 512 })],
      activeId: ID("i"),
    });
    const slot = await editor(server);
    const item = card(slot, "still");
    expect(within(item).getByText(/Image · 512 B/)).toBeTruthy();
    expect(item.querySelector("img")?.getAttribute("src")).toContain(ID("i"));
    expect(item.querySelector("video")).toBeNull();
  });

  it("previews videos with preload=metadata, muted, and never plays them", async () => {
    const server = fakeServer({ library: [entry("a"), entry("b")], activeId: ID("a") });
    const slot = await editor(server);
    const videos = slot.container.querySelectorAll("video");
    expect(videos).toHaveLength(2);
    for (const video of videos) {
      expect(video.getAttribute("preload")).toBe("metadata");
      expect(video.hasAttribute("autoplay")).toBe(false);
      expect(video.muted).toBe(true);
      expect(video.hasAttribute("controls")).toBe(false);
    }
    expect(playSpy).not.toHaveBeenCalled();
  });

  it("shows a load failure instead of the editor", async () => {
    const server = fakeServer();
    server.handlers.get = () => {
      throw new Error("plugin is restarting");
    };
    const app = await loadPluginApp(() => import("../../app"));
    const slot = renderSlot(detailSection("background")!, {}, { rpc: prefixed(server.handlers) as never });
    expect((await slot.findByRole("alert")).textContent).toBe("plugin is restarting");
  });

  it("picks up a change from another window over the realtime signal", async () => {
    const server = fakeServer({ library: [entry("a")], activeId: null });
    const slot = await editor(server);
    expect(slot.getByText("No background")).toBeTruthy();
    server.state.activeId = ID("a");
    server.state.library = [entry("z", { name: "from the CLI" }), entry("a")];
    await slot.behavior.emitRealtime("background:changed", null);
    await settle();
    expect(slot.getByText("2 of 32")).toBeTruthy();
    expect(slot.getByRole("listitem", { name: "from the CLI" })).toBeTruthy();
    expect(slot.getByText("Active: clip a")).toBeTruthy();
  });
});

describe("read order", () => {
  /** Holds the next `get`: it reads the server now and answers when released. */
  function holdNextGet(server: ReturnType<typeof fakeServer>) {
    const read = server.handlers.get;
    let release: () => void = () => {};
    server.handlers.get = () => {
      server.handlers.get = read;
      const stale = read();
      return new Promise<Snapshot>((resolve) => { release = () => resolve(stale); }) as never;
    };
    return () => act(async () => release());
  }

  /** Commits the next upload on the server at once but holds its reply until released. */
  function holdUploadReply(server: ReturnType<typeof fakeServer>) {
    const finish = server.handlers.finishUpload;
    let release: () => void = () => {};
    let committed = false;
    server.handlers.finishUpload = async (input) => {
      server.handlers.finishUpload = finish;
      const reply = await finish(input);
      committed = true;
      return new Promise<Snapshot>((resolve) => { release = () => resolve(reply); });
    };
    return {
      committed: () => committed,
      release: () => act(async () => release()),
    };
  }

  const chooseClip = (slot: ReturnType<typeof renderSlot>) =>
    fireEvent.change(slot.getByLabelText("Choose a video or image file"), {
      target: { files: [new File([new Uint8Array([0, 0, 0, 0x18, 0x66, 0x74, 0x79, 0x70])], "late.mp4", { type: "video/mp4" })] },
    });
  const opacity = (slot: ReturnType<typeof renderSlot>) =>
    (slot.getByRole("slider", { name: "Opacity" }) as HTMLInputElement).value;

  it("does not let a late upload reply undo a newer snapshot delivered by a signal", async () => {
    const server = fakeServer({ library: [entry("a")], activeId: ID("a") });
    const upload = holdUploadReply(server);
    const slot = await editor(server);
    chooseClip(slot);
    await vi.waitFor(() => expect(upload.committed()).toBe(true));

    server.state.settings.opacity = 0.7; // another window changes it after the upload committed
    await slot.behavior.emitRealtime("background:changed", null);
    await settle();
    expect(opacity(slot)).toBe("0.7");
    expect(slot.getByText("Active: late")).toBeTruthy();

    await upload.release();
    await settle();
    expect(opacity(slot)).toBe("0.7");
    expect(slot.getByText("Active: late")).toBeTruthy();
  });

  it("does not let a late upload reply undo a newer snapshot read on reconnect", async () => {
    const server = fakeServer({ library: [entry("a")], activeId: ID("a") });
    const upload = holdUploadReply(server);
    const slot = await editor(server);
    chooseClip(slot);
    await vi.waitFor(() => expect(upload.committed()).toBe(true));

    await slot.behavior.setRealtimeConnectionState("reconnecting");
    server.state.settings.opacity = 0.7; // missed while disconnected
    await slot.behavior.setRealtimeConnectionState("connected");
    await settle();
    expect(opacity(slot)).toBe("0.7");

    await upload.release();
    await settle();
    expect(opacity(slot)).toBe("0.7");
    expect(slot.getByText("Active: late")).toBeTruthy();
  });

  it("does not let a change's reply drop a read that was sent after the change", async () => {
    const server = fakeServer({ library: [entry("b"), entry("a")], activeId: ID("a") });
    const slot = await editor(server);
    let releaseUse: () => void = () => {};
    const setActive = server.handlers.setActive;
    server.handlers.setActive = (input) => {
      const reply = setActive(input);
      return new Promise<Snapshot>((resolve) => { releaseUse = () => resolve(reply); }) as never;
    };
    fireEvent.click(slot.getByRole("button", { name: "Use clip b" }));
    await settle();
    const releaseRead = holdNextGet(server);
    server.state.settings.opacity = 0.7;
    await slot.behavior.emitRealtime("background:changed", null); // sent after the change; answers last
    await act(async () => releaseUse());
    await settle();
    await releaseRead();
    await settle();
    expect(slot.getByText("Active: clip b")).toBeTruthy();
    expect(opacity(slot)).toBe("0.7");
  });

  it("does not read again after a change: its reply says where it sits in commit order", async () => {
    const server = fakeServer({ library: [entry("b"), entry("a")], activeId: ID("a") });
    const slot = await editor(server);
    const before = server.callsTo("get").length;
    fireEvent.click(slot.getByRole("button", { name: "Use clip b" }));
    await settle();
    expect(server.callsTo("get").length).toBe(before);
    expect(slot.getByText("Active: clip b")).toBeTruthy();
  });

  async function render(server: ReturnType<typeof fakeServer>) {
    const app = await loadPluginApp(() => import("../../app"));
    const section = detailSection("background")!;
    return renderSlot(section, {}, { rpc: prefixed(server.handlers) as never, realtimeConnectionState: "connected" });
  }

  it("keeps the newer snapshot when the mount read answers last, across reconnect and a failed read", async () => {
    const server = fakeServer({ library: [entry("b"), entry("a")], activeId: ID("a") });
    const releaseMountRead = holdNextGet(server);
    const slot = await render(server);
    await settle();

    server.state.activeId = ID("b");
    await slot.behavior.emitRealtime("background:changed", null);
    expect(await slot.findByText("Active: clip b")).toBeTruthy();

    await slot.behavior.setRealtimeConnectionState("reconnecting");
    await slot.behavior.setRealtimeConnectionState("connected");
    await settle();
    expect(server.callsTo("get")).toHaveLength(3);
    expect(slot.getByText("Active: clip b")).toBeTruthy();

    const read = server.handlers.get;
    server.handlers.get = () => {
      throw new Error("plugin is restarting");
    };
    await slot.behavior.emitRealtime("background:changed", null);
    await settle();
    server.handlers.get = read;

    await releaseMountRead();
    await settle();
    expect(slot.getByText("Active: clip b")).toBeTruthy();
    expect(card(slot, "clip b").getAttribute("data-active")).toBe("true");
  });

  it("reads again when the realtime connection comes back, but not on the first connect", async () => {
    const server = fakeServer({ library: [entry("a")], activeId: null });
    const slot = await editor(server);
    await settle();
    expect(server.callsTo("get")).toHaveLength(1);
    server.state.activeId = ID("a");
    await slot.behavior.setRealtimeConnectionState("reconnecting");
    await settle();
    expect(server.callsTo("get")).toHaveLength(1);
    await slot.behavior.setRealtimeConnectionState("connected");
    await settle();
    expect(server.callsTo("get")).toHaveLength(2);
    expect(slot.getByText("Active: clip a")).toBeTruthy();
  });

  it("recovers a failed mount read when the connection comes back", async () => {
    const server = fakeServer({ library: [entry("a")], activeId: ID("a") });
    const read = server.handlers.get;
    server.handlers.get = () => {
      throw new Error("plugin is restarting");
    };
    const app = await loadPluginApp(() => import("../../app"));
    const section = detailSection("background")!;
    const slot = renderSlot(section, {}, { rpc: prefixed(server.handlers) as never, realtimeConnectionState: "reconnecting" });
    expect((await slot.findByRole("alert")).textContent).toBe("plugin is restarting");
    server.handlers.get = read;
    await slot.behavior.setRealtimeConnectionState("connected");
    expect(await slot.findByText("Active: clip a")).toBeTruthy();
    expect(slot.queryByRole("alert")).toBeNull();
  });

  it("does not let a read sent before a change undo the change's answer", async () => {
    const server = fakeServer({ library: [entry("b"), entry("a")], activeId: ID("a") });
    const slot = await editor(server);
    const releaseRead = holdNextGet(server);
    await slot.behavior.emitRealtime("background:changed", null); // reads "a is active", answers late
    fireEvent.click(slot.getByRole("button", { name: "Use clip b" }));
    expect(await slot.findByText("Active: clip b")).toBeTruthy();
    await releaseRead();
    await settle();
    expect(slot.getByText("Active: clip b")).toBeTruthy();
  });

  it("does not show a superseded read's failure", async () => {
    const server = fakeServer({ library: [entry("a")], activeId: ID("a") });
    const slot = await editor(server);
    const read = server.handlers.get;
    let fail: () => void = () => {};
    server.handlers.get = () => {
      server.handlers.get = read;
      return new Promise((_resolve, reject) => { fail = () => reject(new Error("plugin is restarting")); }) as never;
    };
    await slot.behavior.emitRealtime("background:changed", null);
    await slot.behavior.emitRealtime("background:changed", null);
    await settle();
    await act(async () => fail());
    await settle();
    expect(slot.queryByRole("alert")).toBeNull();
    expect(slot.getByText("Active: clip a")).toBeTruthy();
  });
});

describe("add by URL", () => {
  it("adds, shows Downloading… meanwhile, then clears the field and shows the entry", async () => {
    const server = fakeServer();
    let release: () => void = () => {};
    server.hooks.addFromUrl = () => new Promise<void>((resolve) => { release = resolve; });
    const slot = await editor(server);
    const input = slot.getByLabelText("Media URL") as HTMLInputElement;
    const add = slot.getByRole("button", { name: "Add" }) as HTMLButtonElement;
    expect(add.disabled).toBe(true);

    fireEvent.change(input, { target: { value: "  https://example.com/city.mp4  " } });
    expect(add.disabled).toBe(false);
    fireEvent.click(add);
    await settle();
    expect(slot.getByRole("button", { name: "Downloading…" }).hasAttribute("disabled")).toBe(true);
    expect(input.disabled).toBe(true);
    expect(server.callsTo("addFromUrl")).toEqual([{ url: "https://example.com/city.mp4" }]);

    await act(async () => release());
    await settle();
    expect(slot.getByRole("button", { name: "Add" })).toBeTruthy();
    expect((slot.getByLabelText("Media URL") as HTMLInputElement).value).toBe("");
    expect(slot.getByText("Active: added clip")).toBeTruthy();
    expect(slot.getByRole("listitem", { name: "added clip" })).toBeTruthy();
  });

  it("shows the server's error text next to the field and keeps the URL", async () => {
    const server = fakeServer();
    const message = "192.168.1.5 is on a private or local network, so GenUI Next won't download from it.";
    server.hooks.addFromUrl = () => {
      throw new Error(message);
    };
    const slot = await editor(server);
    fireEvent.change(slot.getByLabelText("Media URL"), { target: { value: "http://192.168.1.5/a.mp4" } });
    fireEvent.click(slot.getByRole("button", { name: "Add" }));
    await settle();
    const alert = slot.getByRole("alert");
    expect(alert.textContent).toBe(message);
    // The message sits in the same column as the field.
    expect(alert.parentElement?.contains(slot.getByLabelText("Media URL"))).toBe(true);
    expect((slot.getByLabelText("Media URL") as HTMLInputElement).value).toBe("http://192.168.1.5/a.mp4");
    expect(slot.getByRole("button", { name: "Add" })).toBeTruthy();
    expect(slot.getByText("No background")).toBeTruthy();
  });

  it("clears the error once the URL is edited, and submits with Enter", async () => {
    const server = fakeServer();
    let fail = true;
    server.hooks.addFromUrl = () => {
      if (fail) throw new Error("The server answered 404 Not Found.");
    };
    const slot = await editor(server);
    const input = slot.getByLabelText("Media URL");
    fireEvent.change(input, { target: { value: "https://example.com/a.mp4" } });
    fireEvent.submit(input.closest("form")!);
    await settle();
    expect(slot.getByRole("alert").textContent).toContain("404");
    fail = false;
    fireEvent.change(input, { target: { value: "https://example.com/b.mp4" } });
    expect(slot.queryByRole("alert")).toBeNull();
    fireEvent.submit(input.closest("form")!);
    await settle();
    expect(server.callsTo("addFromUrl")).toHaveLength(2);
  });

  it("ignores a blank URL", async () => {
    const server = fakeServer();
    const slot = await editor(server);
    fireEvent.change(slot.getByLabelText("Media URL"), { target: { value: "   " } });
    fireEvent.submit(slot.getByLabelText("Media URL").closest("form")!);
    await settle();
    expect(server.callsTo("addFromUrl")).toEqual([]);
  });
});

describe("library actions", () => {
  it("Use switches the active entry; the active entry's Use is disabled", async () => {
    const server = fakeServer({ library: [entry("b"), entry("a")], activeId: ID("a") });
    const slot = await editor(server);
    expect((slot.getByRole("button", { name: "Use clip a" }) as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(slot.getByRole("button", { name: "Use clip b" }));
    await settle();
    expect(server.callsTo("setActive")).toEqual([{ id: ID("b") }]);
    expect(slot.getByText("Active: clip b")).toBeTruthy();
    expect((slot.getByRole("button", { name: "Use clip a" }) as HTMLButtonElement).disabled).toBe(false);
  });

  it("renames on click, Enter, and blur; Escape and a blank name change nothing", async () => {
    const server = fakeServer({ library: [entry("a")], activeId: ID("a") });
    const slot = await editor(server);

    fireEvent.click(slot.getByText("clip a", { selector: "button" }));
    let box = slot.getByLabelText("Rename clip a");
    fireEvent.change(box, { target: { value: "  Night city  " } });
    fireEvent.keyDown(box, { key: "Enter" });
    await settle();
    expect(server.callsTo("rename")).toEqual([{ id: ID("a"), name: "Night city" }]);
    expect(slot.getByText("Night city", { selector: "button" })).toBeTruthy();

    fireEvent.click(slot.getByText("Night city", { selector: "button" }));
    box = slot.getByLabelText("Rename Night city");
    fireEvent.change(box, { target: { value: "discarded" } });
    fireEvent.keyDown(box, { key: "Escape" });
    await settle();
    expect(slot.getByText("Night city", { selector: "button" })).toBeTruthy();

    fireEvent.click(slot.getByText("Night city", { selector: "button" }));
    box = slot.getByLabelText("Rename Night city");
    fireEvent.change(box, { target: { value: "   " } });
    fireEvent.blur(box);
    await settle();

    fireEvent.click(slot.getByText("Night city", { selector: "button" }));
    box = slot.getByLabelText("Rename Night city");
    fireEvent.change(box, { target: { value: "By blur" } });
    fireEvent.blur(box);
    await settle();
    expect(server.callsTo("rename")).toEqual([
      { id: ID("a"), name: "Night city" },
      { id: ID("a"), name: "By blur" },
    ]);
  });

  it("Remove deletes the entry; removing the active one leaves no background", async () => {
    const server = fakeServer({ library: [entry("b"), entry("a")], activeId: ID("a") });
    const slot = await editor(server);
    fireEvent.click(slot.getByRole("button", { name: "Remove clip a" }));
    await settle();
    expect(server.callsTo("remove")).toEqual([{ id: ID("a") }]);
    expect(slot.getByText("No background")).toBeTruthy();
    expect(slot.queryByRole("listitem", { name: "clip a" })).toBeNull();
    expect(slot.getByRole("listitem", { name: "clip b" })).toBeTruthy();
  });

  it("shows a refused action's message", async () => {
    const server = fakeServer({ library: [entry("a")] });
    server.handlers.setActive = () => {
      throw new Error("No background has that id.");
    };
    const slot = await editor(server);
    fireEvent.click(slot.getByRole("button", { name: "Use clip a" }));
    await settle();
    expect(slot.getByRole("alert").textContent).toBe("No background has that id.");
  });
});

describe("controls", () => {
  it("every control saves its own setting immediately", async () => {
    const server = fakeServer();
    const slot = await editor(server);

    fireEvent.click(slot.getByRole("checkbox", { name: /Show the background/ }));
    await settle();
    fireEvent.click(slot.getByRole("radio", { name: "New thread only" }));
    await settle();
    fireEvent.click(slot.getByRole("checkbox", { name: /Half wallpaper on New thread/ }));
    await settle();
    fireEvent.click(slot.getByRole("radio", { name: "Contain" }));
    await settle();
    fireEvent.click(slot.getByRole("checkbox", { name: /Pause when BB is not focused/ }));
    await settle();

    expect(server.callsTo("updateSettings")).toEqual([
      { enabled: false },
      { scope: "new-thread" },
      { halfOnNewThread: true },
      { fit: "contain" },
      { pauseOnBlur: false },
    ]);
    expect(server.state.settings).toEqual<Settings>({
      enabled: false,
      scope: "new-thread",
      halfOnNewThread: true,
      opacity: 1,
      glass: 0,
      fit: "contain",
      pauseOnBlur: false,
    });
    expect(slot.getByRole("radio", { name: "New thread only" }).getAttribute("aria-checked")).toBe("true");
    expect(slot.getByRole("radio", { name: "All screens" }).getAttribute("aria-checked")).toBe("false");
  });

  // The Scope and Fit groups, by keyboard: one tab stop on the checked choice,
  // and each key moves to a choice, selects it and saves it, wrapping.
  it.each([
    ["Where it shows", "All screens", "ArrowRight", "New thread only", { scope: "new-thread" }],
    ["Where it shows", "All screens", "ArrowLeft", "New thread only", { scope: "new-thread" }],
    ["Where it shows", "All screens", "End", "New thread only", { scope: "new-thread" }],
    ["Fit", "Cover", "ArrowDown", "Contain", { fit: "contain" }],
    ["Fit", "Cover", "ArrowUp", "Contain", { fit: "contain" }],
    ["Fit", "Cover", "Home", "Cover", {}],
  ] as const)("%s: from %s, %s moves to, selects and saves %s", async (group, from, key, to, saved) => {
    const server = fakeServer();
    const slot = await editor(server);
    const radios = within(slot.getByRole("radiogroup", { name: group }));
    const radio = (name: string) => radios.getByRole("radio", { name });
    const stops = () => radios.getAllByRole("radio").map((choice) => [choice.textContent, choice.tabIndex]);
    expect(stops().filter(([, stop]) => stop === 0)).toEqual([[from, 0]]);
    radio(from).focus();
    await act(async () => fireEvent.keyDown(radio(from), { key }));
    await settle();
    expect(document.activeElement).toBe(radio(to));
    expect(radio(to).getAttribute("aria-checked")).toBe("true");
    expect(stops().filter(([, stop]) => stop === 0)).toEqual([[to, 0]]);
    expect(server.callsTo("updateSettings")).toEqual(Object.keys(saved).length === 0 ? [] : [saved]);
    for (const choice of radios.getAllByRole("radio")) {
      expect(choice.className.split(/\s+/)).toEqual(expect.arrayContaining(["focus-visible:outline-none", "focus-visible:ring-2", "focus-visible:ring-ring"]));
    }
  });

  /** A group's accessible description: the text of the elements its aria-describedby names, in order. */
  const description = (group: HTMLElement) =>
    (group.getAttribute("aria-describedby") ?? "")
      .split(/\s+/)
      .filter((id) => id !== "")
      .map((id) => document.getElementById(id)?.textContent ?? `<missing ${id}>`)
      .join(" ");

  it("describes a choice group with its hint, and with the conflict note while it shows, as the chat editor does", () => {
    const options = [
      { value: "cover", label: "Cover" },
      { value: "contain", label: "Contain" },
    ] as const;
    const { rerender, getByRole } = render(
      <ChoiceField path="fit" label="Fit" hint="How the clip fills the screen." note={undefined} value="cover" options={options} onChange={() => {}} />,
    );
    expect(description(getByRole("radiogroup", { name: "Fit" }))).toBe("How the clip fills the screen.");
    rerender(<ChoiceField path="fit" label="Fit" hint="How the clip fills the screen." note value="cover" options={options} onChange={() => {}} />);
    expect(description(getByRole("radiogroup", { name: "Fit" }))).toBe(`How the clip fills the screen. ${CONFLICT_NOTE}`);
    rerender(<ChoiceField path="fit" label="Fit" note value="cover" options={options} onChange={() => {}} />);
    expect(description(getByRole("radiogroup", { name: "Fit" }))).toBe(CONFLICT_NOTE);
  });

  it("gives the editor's choice groups no description while they have no hint and no note", async () => {
    const slot = await editor(fakeServer());
    for (const name of ["Where it shows", "Fit"]) expect(slot.getByRole("radiogroup", { name }).hasAttribute("aria-describedby"), name).toBe(false);
  });

  it("reflects the stored settings", async () => {
    const server = fakeServer({
      settings: { ...DEFAULT_SETTINGS, scope: "new-thread", opacity: 0.4, glass: 0.25, fit: "contain", pauseOnBlur: false },
    });
    const slot = await editor(server);
    expect(slot.getByRole("radio", { name: "New thread only" }).getAttribute("aria-checked")).toBe("true");
    expect(slot.getByRole("radio", { name: "Contain" }).getAttribute("aria-checked")).toBe("true");
    expect((slot.getByRole("slider", { name: "Opacity" }) as HTMLInputElement).value).toBe("0.4");
    expect((slot.getByRole("slider", { name: "Glass" }) as HTMLInputElement).value).toBe("0.25");
    expect(slot.getByRole("checkbox", { name: /Pause when BB/ }).getAttribute("aria-checked")).toBe("false");
    expect(slot.getByText("40%")).toBeTruthy();
  });

  it("bounds the sliders to the settings ranges", async () => {
    const slot = await editor(fakeServer());
    const opacity = slot.getByRole("slider", { name: "Opacity" }) as HTMLInputElement;
    const glass = slot.getByRole("slider", { name: "Glass" }) as HTMLInputElement;
    expect([opacity.min, opacity.max]).toEqual(["0.1", "1"]);
    expect([glass.min, glass.max]).toEqual(["0", "1"]);
  });

  it("Reset to defaults restores the settings and keeps the library", async () => {
    const server = fakeServer({
      library: [entry("a")],
      activeId: ID("a"),
      settings: { ...DEFAULT_SETTINGS, opacity: 0.3, glass: 0.9, enabled: false },
    });
    const slot = await editor(server);
    fireEvent.click(slot.getByRole("button", { name: "Reset to defaults" }));
    await settle();
    expect(server.callsTo("reset")).toHaveLength(1);
    expect((slot.getByRole("slider", { name: "Opacity" }) as HTMLInputElement).value).toBe("1");
    expect(slot.getByText("Active: clip a")).toBeTruthy();
  });
});

describe("sliders: debounce and the local draft", () => {
  it("shows the new value at once and saves once, 150 ms after the last change", async () => {
    const server = fakeServer();
    const slot = await editor(server);
    vi.useFakeTimers();
    const slider = slot.getByRole("slider", { name: "Opacity" }) as HTMLInputElement;

    fireEvent.change(slider, { target: { value: "0.8" } });
    expect(slider.value).toBe("0.8");
    fireEvent.change(slider, { target: { value: "0.6" } });
    fireEvent.change(slider, { target: { value: "0.5" } });
    await act(async () => { await vi.advanceTimersByTimeAsync(SLIDER_DEBOUNCE_MS - 1); });
    expect(server.callsTo("updateSettings")).toEqual([]);
    await act(async () => { await vi.advanceTimersByTimeAsync(1); });
    expect(server.callsTo("updateSettings")).toEqual([{ opacity: 0.5 }]);
    expect(slider.value).toBe("0.5");
  });

  it("debounces each slider independently", async () => {
    const server = fakeServer();
    const slot = await editor(server);
    vi.useFakeTimers();
    fireEvent.change(slot.getByRole("slider", { name: "Opacity" }), { target: { value: "0.7" } });
    fireEvent.change(slot.getByRole("slider", { name: "Glass" }), { target: { value: "0.3" } });
    await act(async () => { await vi.advanceTimersByTimeAsync(SLIDER_DEBOUNCE_MS); });
    expect(server.callsTo("updateSettings")).toEqual([{ opacity: 0.7 }, { glass: 0.3 }]);
  });

  it("does not let a snapshot arriving mid-save snap the slider back", async () => {
    const server = fakeServer();
    let finishSave: () => void = () => {};
    server.hooks.updateSettings = () => new Promise<void>((resolve) => { finishSave = resolve; });
    const slot = await editor(server);
    const slider = slot.getByRole("slider", { name: "Opacity" }) as HTMLInputElement;

    fireEvent.change(slider, { target: { value: "0.5" } });
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, SLIDER_DEBOUNCE_MS + 20)); });
    expect(server.callsTo("updateSettings")).toEqual([{ opacity: 0.5 }]); // in flight

    // A refetch lands with the server's old value while the save is still out.
    await slot.behavior.emitRealtime("background:changed", null);
    await settle();
    expect(slider.value).toBe("0.5");
    expect(slot.getByText("50%")).toBeTruthy();

    await act(async () => finishSave());
    await settle();
    expect(slider.value).toBe("0.5");
  });

  it("lets the next snapshot after the save settles win", async () => {
    const server = fakeServer();
    const slot = await editor(server);
    const slider = slot.getByRole("slider", { name: "Opacity" }) as HTMLInputElement;
    fireEvent.change(slider, { target: { value: "0.5" } });
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, SLIDER_DEBOUNCE_MS + 30)); });
    expect(slider.value).toBe("0.5");

    // Another window changes it afterwards: that snapshot wins.
    server.state.settings.opacity = 0.9;
    await slot.behavior.emitRealtime("background:changed", null);
    await settle();
    expect(slider.value).toBe("0.9");
  });

  it("keeps a newer edit's draft while it waits for the older save, then sends it", async () => {
    const server = fakeServer();
    const releases: Array<() => void> = [];
    server.hooks.updateSettings = () => new Promise<void>((resolve) => releases.push(resolve));
    const slot = await editor(server);
    const slider = slot.getByRole("slider", { name: "Glass" }) as HTMLInputElement;

    fireEvent.change(slider, { target: { value: "0.2" } });
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, SLIDER_DEBOUNCE_MS + 20)); });
    fireEvent.change(slider, { target: { value: "0.7" } });
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, SLIDER_DEBOUNCE_MS + 20)); });
    expect(releases).toHaveLength(1); // one save per setting in flight

    await act(async () => releases[0]!()); // the older save settles; the newer goes out
    await settle();
    expect(releases).toHaveLength(2);
    await slot.behavior.emitRealtime("background:changed", null);
    await settle();
    expect(slider.value).toBe("0.7"); // still the newer draft

    await act(async () => releases[1]!());
    await settle();
    expect(slider.value).toBe("0.7");
    expect(server.callsTo("updateSettings")).toEqual([{ glass: 0.2 }, { glass: 0.7 }]);
  });

  it("returns to the server's value when a save is refused", async () => {
    const server = fakeServer({ settings: { ...DEFAULT_SETTINGS, opacity: 0.8 } });
    server.handlers.updateSettings = () => {
      throw new Error("Settings could not be saved.");
    };
    const slot = await editor(server);
    const slider = slot.getByRole("slider", { name: "Opacity" }) as HTMLInputElement;
    fireEvent.change(slider, { target: { value: "0.3" } });
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, SLIDER_DEBOUNCE_MS + 30)); });
    expect(slot.getByRole("alert").textContent).toBe("Settings could not be saved.");
    expect(slider.value).toBe("0.8");
  });

  it("sends a slider value still waiting to be saved when the page is left", async () => {
    const server = fakeServer();
    const slot = await editor(server);
    fireEvent.change(slot.getByRole("slider", { name: "Opacity" }), { target: { value: "0.35" } });
    expect(server.callsTo("updateSettings")).toEqual([]);
    slot.lifecycle.unmount();
    await settle();
    expect(server.callsTo("updateSettings")).toEqual([{ opacity: 0.35 }]);
  });

  it("does not send anything on unmount when nothing is pending", async () => {
    const server = fakeServer();
    const slot = await editor(server);
    slot.lifecycle.unmount();
    await settle();
    expect(server.callsTo("updateSettings")).toEqual([]);
  });

  it("Reset cancels a slider value that was still waiting", async () => {
    const server = fakeServer({ settings: { ...DEFAULT_SETTINGS, opacity: 0.8 } });
    const slot = await editor(server);
    fireEvent.change(slot.getByRole("slider", { name: "Opacity" }), { target: { value: "0.2" } });
    fireEvent.click(slot.getByRole("button", { name: "Reset to defaults" }));
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, SLIDER_DEBOUNCE_MS + 30)); });
    expect(server.callsTo("updateSettings")).toEqual([]);
    expect((slot.getByRole("slider", { name: "Opacity" }) as HTMLInputElement).value).toBe("1");
  });
});

describe("1080p warning", () => {
  const WARNING = "Larger than 1080p; expect higher GPU use.";

  function measure(item: HTMLElement, width: number, height: number) {
    const video = item.querySelector("video") as HTMLVideoElement;
    Object.defineProperty(video, "videoWidth", { configurable: true, value: width });
    Object.defineProperty(video, "videoHeight", { configurable: true, value: height });
    fireEvent.loadedMetadata(video);
  }

  it("warns for a 4K active video", async () => {
    const slot = await editor(fakeServer({ library: [entry("a")], activeId: ID("a") }));
    expect(slot.queryByText(WARNING)).toBeNull();
    measure(card(slot, "clip a"), 3840, 2160);
    expect(slot.getByText(WARNING)).toBeTruthy();
  });

  it("does not warn for a 960x540 or exactly 1920x1080 video", async () => {
    const slot = await editor(fakeServer({ library: [entry("a")], activeId: ID("a") }));
    measure(card(slot, "clip a"), 960, 540);
    expect(slot.queryByText(WARNING)).toBeNull();
    measure(card(slot, "clip a"), 1920, 1080);
    expect(slot.queryByText(WARNING)).toBeNull();
  });

  it("warns when only one dimension exceeds the limit", async () => {
    const slot = await editor(fakeServer({ library: [entry("a")], activeId: ID("a") }));
    measure(card(slot, "clip a"), 1921, 800);
    expect(slot.getByText(WARNING)).toBeTruthy();
    measure(card(slot, "clip a"), 800, 1081);
    expect(slot.getByText(WARNING)).toBeTruthy();
  });

  it("is about the active entry only", async () => {
    const server = fakeServer({ library: [entry("b"), entry("a")], activeId: ID("a") });
    const slot = await editor(server);
    measure(card(slot, "clip b"), 3840, 2160); // a 4K entry that is not active
    expect(slot.queryByText(WARNING)).toBeNull();
    fireEvent.click(slot.getByRole("button", { name: "Use clip b" }));
    await settle();
    expect(slot.getByText(WARNING)).toBeTruthy();
  });

  it("goes away when the 4K entry stops being active", async () => {
    const server = fakeServer({ library: [entry("b"), entry("a")], activeId: ID("b") });
    const slot = await editor(server);
    measure(card(slot, "clip b"), 3840, 2160);
    expect(slot.getByText(WARNING)).toBeTruthy();
    fireEvent.click(slot.getByRole("button", { name: "Use clip a" }));
    await settle();
    expect(slot.queryByText(WARNING)).toBeNull();
  });
});


describe("upload from disk", () => {
  const MiB = 1024 * 1024;

  function fileOf(size: number, name = "city.mp4", type = "video/mp4"): { file: File; bytes: Uint8Array } {
    const bytes = new Uint8Array(size);
    for (let index = 0; index < size; index += 1) bytes[index] = (index * 7 + 3) % 256; // includes 0x00 and 0xFF
    bytes.set([0, 0, 0, 0x18, 0x66, 0x74, 0x79, 0x70], 0);
    return { file: new File([bytes], name, { type }), bytes };
  }

  const chooser = (slot: ReturnType<typeof renderSlot>) =>
    slot.getByLabelText("Choose a video or image file") as HTMLInputElement;
  const choose = (slot: ReturnType<typeof renderSlot>, file: File) =>
    fireEvent.change(chooser(slot), { target: { files: [file] } });
  const bar = (slot: ReturnType<typeof renderSlot>) => slot.queryByRole("progressbar");

  /** Holds each chunk until the test lets it through. */
  function gate(server: ReturnType<typeof fakeServer>) {
    const waiting: Array<() => void> = [];
    server.hooks.appendChunk = () => new Promise<void>((resolve) => waiting.push(resolve));
    const release = async () => {
      await vi.waitFor(() => expect(waiting.length).toBeGreaterThan(0));
      waiting.shift()!();
      await settle();
    };
    return { release };
  }

  it("offers a drop zone and a picker limited to the accepted types", async () => {
    const slot = await editor(fakeServer());
    expect(slot.getByTestId("drop-zone")).toBeTruthy();
    expect(slot.getByRole("button", { name: "Choose a file" })).toBeTruthy();
    expect(chooser(slot).accept).toBe(UPLOAD_ACCEPT);
    for (const extension of [".mp4", ".webm", ".png", ".jpg", ".webp"]) {
      expect(chooser(slot).accept).toContain(extension);
    }
    const click = vi.spyOn(HTMLInputElement.prototype, "click").mockImplementation(() => {});
    fireEvent.click(slot.getByRole("button", { name: "Choose a file" }));
    expect(click).toHaveBeenCalled();
  });

  it("shows progress while chunks go up, then stores the file and makes it active", async () => {
    const server = fakeServer();
    const { release } = gate(server);
    const slot = await editor(server);
    const { file } = fileOf(5 * MiB, "city.mp4");

    choose(slot, file);
    await settle();
    expect(bar(slot)?.getAttribute("aria-label")).toBe("Uploading city");
    expect(bar(slot)?.getAttribute("aria-valuenow")).toBe("0");
    expect(slot.getByText("Uploading city")).toBeTruthy();
    expect(slot.getByRole("button", { name: "Cancel" })).toBeTruthy();

    await release(); // chunk 0: 2 MiB of 5 MiB
    expect(bar(slot)?.getAttribute("aria-valuenow")).toBe("40");
    expect(slot.getByText("2.0 MB of 5.0 MB")).toBeTruthy();
    await release(); // chunk 1
    expect(bar(slot)?.getAttribute("aria-valuenow")).toBe("80");
    await release(); // chunk 2, the last
    await settle();

    expect(bar(slot)).toBeNull();
    expect(server.callsTo("finishUpload")).toHaveLength(1);
    expect(slot.getByText("Active: city")).toBeTruthy();
    expect(slot.getByRole("listitem", { name: "city" })).toBeTruthy();
    expect(slot.getByRole("button", { name: "Choose a file" })).toBeTruthy();
  });

  it("sends the exact bytes in order, in 2 MiB chunks, after declaring the file", async () => {
    const server = fakeServer();
    const slot = await editor(server);
    const { file, bytes } = fileOf(5 * MiB + 1234, "Night City.final.mp4");
    choose(slot, file);
    await vi.waitFor(() => expect(server.callsTo("finishUpload")).toHaveLength(1));

    expect(server.callsTo("beginUpload")).toEqual([
      { name: "Night City.final", mime: "video/mp4", size: bytes.length },
    ]);
    expect(server.callsTo("appendChunk")).toEqual([
      { uploadId: "u".repeat(24), index: 0, length: MAX_CHUNK_BYTES },
      { uploadId: "u".repeat(24), index: 1, length: MAX_CHUNK_BYTES },
      { uploadId: "u".repeat(24), index: 2, length: 1 * MiB + 1234 },
    ]);
    expect(Buffer.concat(server.upload.chunks).equals(Buffer.from(bytes))).toBe(true);
    // begin, then every chunk, then finish
    expect(server.calls.map(([method]) => method).filter((method) => /Upload|Chunk/.test(method))).toEqual([
      "beginUpload",
      "appendChunk",
      "appendChunk",
      "appendChunk",
      "finishUpload",
    ]);
  });

  it("accepts a dropped file", async () => {
    const server = fakeServer();
    const slot = await editor(server);
    const { file } = fileOf(300, "dropped.webm", "video/webm");
    fireEvent.drop(slot.getByTestId("drop-zone"), { dataTransfer: { files: [file] } });
    await vi.waitFor(() => expect(server.callsTo("finishUpload")).toHaveLength(1));
    expect(server.callsTo("beginUpload")).toEqual([{ name: "dropped", mime: "video/webm", size: 300 }]);
    expect(slot.getByText("Active: dropped")).toBeTruthy();
  });

  it("highlights the zone while a file is dragged over it", async () => {
    const slot = await editor(fakeServer());
    const zone = slot.getByTestId("drop-zone");
    expect(zone.className).not.toContain("bg-muted");
    fireEvent.dragOver(zone);
    expect(zone.className).toContain("bg-muted");
    fireEvent.dragLeave(zone);
    expect(zone.className).not.toContain("bg-muted");
  });

  it("only takes the first of several dropped files", async () => {
    const server = fakeServer();
    const slot = await editor(server);
    const first = fileOf(100, "first.png", "image/png").file;
    const second = fileOf(100, "second.png", "image/png").file;
    fireEvent.drop(slot.getByTestId("drop-zone"), { dataTransfer: { files: [first, second] } });
    await vi.waitFor(() => expect(server.callsTo("finishUpload")).toHaveLength(1));
    expect(server.callsTo("beginUpload")).toHaveLength(1);
    expect(server.callsTo("beginUpload")[0]).toMatchObject({ name: "first" });
  });

  it.each([
    ["clip.webm", "", "video/webm"],
    ["pic.PNG", "", "image/png"],
    ["pic.jpg", "", "image/jpeg"],
    ["pic.jpeg", "", "image/jpeg"],
    ["pic.webp", "", "image/webp"],
    ["clip.mp4", "application/octet-stream", "video/mp4"],
    ["clip.mp4", "video/mp4", "video/mp4"],
    ["clip.mkv", "video/x-matroska", "video/x-matroska"],
    ["notes.txt", "", "application/octet-stream"],
  ])("declares %s (type %j) as %s", async (name, type, expected) => {
    const server = fakeServer();
    server.hooks.beginUpload = () => {
      throw new Error("stop here");
    };
    const slot = await editor(server);
    choose(slot, new File([new Uint8Array(10)], name, { type }));
    await settle();
    expect((server.callsTo("beginUpload")[0] as { mime: string }).mime).toBe(expected);
  });

  it("shows the server's refusal at the start, sends no chunks, and returns to the zone", async () => {
    const server = fakeServer();
    const message = "That file is 70.0 MB; the limit is 64.0 MB.";
    server.hooks.beginUpload = () => {
      throw new Error(message);
    };
    const slot = await editor(server);
    choose(slot, fileOf(1000).file);
    await settle();
    expect(slot.getByRole("alert").textContent).toBe(message);
    expect(server.callsTo("appendChunk")).toEqual([]);
    expect(bar(slot)).toBeNull();
    expect(slot.getByRole("button", { name: "Choose a file" })).toBeTruthy();
    expect(slot.getByText("No background")).toBeTruthy();
  });

  it("shows the server's refusal at the end and changes nothing", async () => {
    const server = fakeServer({ library: [entry("a")], activeId: ID("a") });
    server.hooks.finishUpload = () => {
      throw new Error("That file isn't a supported type. GenUI Next accepts MP4, WebM, PNG, JPEG, and WebP.");
    };
    const slot = await editor(server);
    choose(slot, fileOf(1000, "fake.mp4").file);
    await settle();
    expect(slot.getByRole("alert").textContent).toMatch(/supported type/);
    expect(slot.getByText("Active: clip a")).toBeTruthy();
    expect(slot.getAllByRole("listitem")).toHaveLength(1);
    expect(bar(slot)).toBeNull();
  });

  it("refuses an empty file without calling the server", async () => {
    const server = fakeServer();
    const slot = await editor(server);
    choose(slot, new File([], "empty.mp4", { type: "video/mp4" }));
    await settle();
    expect(slot.getByRole("alert").textContent).toBe("That file is empty.");
    expect(server.callsTo("beginUpload")).toEqual([]);
  });

  it("clears an old upload error when a new upload starts", async () => {
    const server = fakeServer();
    let fail = true;
    server.hooks.beginUpload = () => {
      if (fail) throw new Error("first attempt refused");
    };
    const slot = await editor(server);
    choose(slot, fileOf(100).file);
    await settle();
    expect(slot.getByRole("alert").textContent).toBe("first attempt refused");
    fail = false;
    choose(slot, fileOf(100).file);
    await vi.waitFor(() => expect(server.callsTo("finishUpload")).toHaveLength(1));
    expect(slot.queryByRole("alert")).toBeNull();
  });

  it("Cancel stops after the chunk in flight: no more chunks, no finish, no error", async () => {
    const server = fakeServer();
    const { release } = gate(server);
    const slot = await editor(server);
    choose(slot, fileOf(7 * MiB).file); // four chunks
    await release();
    fireEvent.click(slot.getByRole("button", { name: "Cancel" }));
    await release(); // the chunk that was already in flight completes
    await settle();

    expect(server.callsTo("appendChunk")).toHaveLength(2);
    expect(server.callsTo("finishUpload")).toEqual([]);
    expect(bar(slot)).toBeNull();
    expect(slot.queryByRole("alert")).toBeNull();
    expect(slot.getByRole("button", { name: "Choose a file" })).toBeTruthy();
    expect(slot.getByText("No background")).toBeTruthy();
  });

  it("can upload again after a cancel", async () => {
    const server = fakeServer();
    const { release } = gate(server);
    const slot = await editor(server);
    choose(slot, fileOf(5 * MiB).file);
    await release();
    fireEvent.click(slot.getByRole("button", { name: "Cancel" }));
    await release();
    await settle();

    server.hooks.appendChunk = undefined;
    choose(slot, fileOf(100, "again.png", "image/png").file);
    await vi.waitFor(() => expect(server.callsTo("finishUpload")).toHaveLength(1));
    expect(slot.getByText("Active: again")).toBeTruthy();
  });

  it("ignores a second file while one is uploading", async () => {
    const server = fakeServer();
    const { release } = gate(server);
    const slot = await editor(server);
    choose(slot, fileOf(3 * MiB, "one.mp4").file);
    await settle();
    expect(chooser(slot).disabled).toBe(true);
    fireEvent.drop(slot.getByTestId("drop-zone"), { dataTransfer: { files: [fileOf(100, "two.png", "image/png").file] } });
    await settle();
    expect(server.callsTo("beginUpload")).toHaveLength(1);
    await release();
    await release();
    await settle();
    expect(server.callsTo("finishUpload")).toHaveLength(1);
  });

  it("stops sending when the page is left", async () => {
    const server = fakeServer();
    const { release } = gate(server);
    const slot = await editor(server);
    choose(slot, fileOf(7 * MiB).file);
    await release();
    slot.lifecycle.unmount();
    await release();
    await settle();
    expect(server.callsTo("appendChunk")).toHaveLength(2);
    expect(server.callsTo("finishUpload")).toEqual([]);
  });
});
