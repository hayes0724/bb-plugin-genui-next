// @vitest-environment jsdom
// Work rows in the chat timeline, as BB 0.51 renders them: the controller marks
// each work row with its kind, a delegated agent's rows as nested, and a row
// whose header shows BB's running shimmer as running. Mutations, class changes
// included, are checked once per frame; a thread switch remounts the rows;
// loaders the restyle animates share one phase unless motion is reduced; and
// turning the restyle off leaves no mark, observer or frame behind.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  CHAT_NESTED_ATTRIBUTE,
  CHAT_RUNNING_ATTRIBUTE,
  CHAT_WORK_ATTRIBUTE,
  createChatMarkers,
  syncLoaders,
  workKind,
  type ChatMarkers,
} from "./markers";
import { DEFAULT_CHAT_SETTINGS, type ChatSettings } from "./model";

const settings = (patch: Partial<ChatSettings> = {}): ChatSettings => ({ ...DEFAULT_CHAT_SETTINGS, ...patch });
const nextFrame = async () => {
  await Promise.resolve();
  await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
};

/**
 * A work row as BB renders it: a header button in `.group/timeline-row`, then
 * the collapsible body as its sibling. `label` is the header's text; a running
 * row's verb carries BB's `animate-shine`.
 */
function row(id: string, label: string, { running = false, body = "" } = {}): string {
  const verb = running
    ? `<span class="shrink-0 whitespace-pre text-muted-foreground animate-shine">Running</span><span class="min-w-0 truncate">${label}</span><span class="tabular-nums">17s</span>`
    : `<span class="min-w-0 truncate whitespace-pre text-subtle-foreground">${label}</span>`;
  return `<div data-timeline-row-id="${id}"><div class="rounded-md text-muted-foreground w-full">
    <div class="group/timeline-row"><button type="button" aria-expanded="${body === "" ? "false" : "true"}"><span class="min-w-0 max-w-full"><span class="inline-flex min-w-0 max-w-full items-center gap-1.5"><span title="${label}" class="inline-flex">${verb}</span></span></span></button></div>
    <div aria-hidden="${body === "" ? "true" : "false"}" class="grid"><div class="overflow-hidden"><div>${body}</div></div></div>
  </div></div>`;
}
const message = (id: string, text: string) =>
  `<div data-timeline-row-id="${id}"><div data-message-column><div data-markdown-preview><p>${text}</p></div></div></div>`;

/** The ids BB 0.51 gave a seeded turn (seen in a running BB). */
const T = "thr_a";
const IDS = {
  seed: `${T}:user-seed:1`,
  summary: `${T}:fixture-t1:work-summary:${T}:command:t1-c1`,
  c1: `${T}:command:t1-c1`,
  read: `${T}:file-read:t1-r1`,
  task: `${T}:delegation:t1-task`,
  childSummary: `${T}:fixture-t1:work-summary:${T}:delegation:t1-task:child:${T}:command:t1-k1`,
  k1: `${T}:delegation:t1-task:child:${T}:command:t1-k1`,
  k2: `${T}:delegation:t1-task:child:${T}:command:t1-k2`,
  answer: `${T}:assistant:kind:assistant|turn:fixture-t1|parent:root|item:fixture-t1-i1`,
};

/** One turn with its work expanded: a summary holding commands, a read and a delegated agent with its own rows. */
const EXPANDED = `
  ${row(IDS.seed, "Message from a thread")}
  ${row(IDS.summary, "Ran 3 commands, explored 1 file", {
    body: `<div data-detail-scroll-area="summary">
      ${row(IDS.c1, "Ran npm test")}
      ${row(IDS.read, "Read README.md")}
      ${row(IDS.task, "Check the styles", {
        body: `<div data-detail-scroll-area="delegation">
          ${row(IDS.childSummary, "Ran 2 commands", { body: `<div data-detail-scroll-area="summary">${row(IDS.k1, "Ran ls features")}${row(IDS.k2, "Ran cat styles.ts")}</div>` })}
        </div>`,
      })}
    </div>`,
  })}
  ${message(IDS.answer, "All checks pass.")}`;

const work = () =>
  Object.fromEntries([...document.querySelectorAll(`[${CHAT_WORK_ATTRIBUTE}]`)].map((element) => [element.getAttribute("data-timeline-row-id"), element.getAttribute(CHAT_WORK_ATTRIBUTE)]));
const nested = () =>
  Object.fromEntries([...document.querySelectorAll(`[${CHAT_NESTED_ATTRIBUTE}]`)].map((element) => [element.getAttribute("data-timeline-row-id"), element.getAttribute(CHAT_NESTED_ATTRIBUTE)]));
const running = () => [...document.querySelectorAll(`[${CHAT_RUNNING_ATTRIBUTE}]`)].map((element) => element.getAttribute("data-timeline-row-id"));
const anyWorkMark = () => document.querySelector(`[${CHAT_WORK_ATTRIBUTE}], [${CHAT_NESTED_ATTRIBUTE}], [${CHAT_RUNNING_ATTRIBUTE}]`) !== null;

let markers: ChatMarkers | null = null;
beforeEach(() => {
  document.body.innerHTML = EXPANDED;
});
afterEach(() => {
  markers?.dispose();
  markers = null;
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  document.body.innerHTML = "";
});

describe("workKind", () => {
  it.each([
    [IDS.summary, "summary"],
    [IDS.childSummary, "summary"],
    [IDS.c1, "command"],
    [IDS.read, "file-read"],
    [IDS.task, "delegation"],
    [IDS.k1, "command"],
    [`${T}:tool:x1`, "tool"],
    [`${T}:file-change:x2`, "file-change"],
    [`${T}:search:x3`, "search"],
    [`${T}:web-fetch:x4`, "web-fetch"],
    [IDS.seed, null],
    [IDS.answer, null],
    [`${T}:approval:x5`, null],
    [`${T}:question:x6`, null],
    [`${T}:pending-stop`, null],
    ["", null],
  ])("reads %s as %s", (id, kind) => {
    expect(workKind(id)).toBe(kind);
  });
});

describe("work row markers", () => {
  it("marks each work row with its kind and a delegated agent's rows as nested, and no message or seed row", () => {
    markers = createChatMarkers();
    markers.apply(settings());
    expect(work()).toEqual({
      [IDS.summary]: "summary",
      [IDS.c1]: "command",
      [IDS.read]: "file-read",
      [IDS.task]: "delegation",
      [IDS.childSummary]: "summary",
      [IDS.k1]: "command",
      [IDS.k2]: "command",
    });
    expect(nested()).toEqual({ [IDS.childSummary]: "1", [IDS.k1]: "1", [IDS.k2]: "1" });
    expect(running()).toEqual([]);
  });

  it("marks a row running from its own header only, and follows the shimmer as it comes and goes", async () => {
    document.body.innerHTML = row(IDS.summary, "Running 1 command", {
      body: `<div data-detail-scroll-area="summary">${row(IDS.c1, "npm ci")}${row(`${T}:command:t1-c2`, "sleep 600", { running: true })}</div>`,
    });
    markers = createChatMarkers();
    markers.apply(settings());
    // The summary's body holds the running row, but its own header shows no shimmer.
    expect(running()).toEqual([`${T}:command:t1-c2`]);
    // The command finishes: BB drops the shimmer class from the verb.
    const verb = document.querySelector(".animate-shine")!;
    verb.classList.remove("animate-shine");
    verb.textContent = "Ran";
    expect(running()).toEqual([`${T}:command:t1-c2`]);
    await nextFrame();
    expect(running()).toEqual([]);
    // Another row starts: BB adds the class to an existing verb.
    document.querySelector(`[data-timeline-row-id="${IDS.c1}"] .truncate`)!.classList.add("animate-shine");
    await nextFrame();
    expect(running()).toEqual([IDS.c1]);
  });

  it("checks a burst of row mutations in one frame", async () => {
    markers = createChatMarkers();
    markers.apply(settings());
    const frames = vi.spyOn(window, "requestAnimationFrame");
    const area = document.querySelector('[data-detail-scroll-area="summary"]')!;
    for (let index = 0; index < 40; index += 1) area.insertAdjacentHTML("beforeend", row(`${T}:command:burst-${index}`, `Ran step ${index}`, { running: index % 2 === 0 }));
    document.querySelector(`[data-timeline-row-id="${IDS.c1}"] .truncate`)!.classList.add("animate-shine");
    await Promise.resolve();
    await nextFrame();
    // One frame for the controller; the other request is the test's own.
    expect(frames.mock.calls.length).toBe(2);
    expect(Object.keys(work()).filter((id) => id.includes("burst-")).length).toBe(40);
    expect(running()).toHaveLength(21);
  });

  it("marks the new thread's rows after a thread switch, and leaves none from the old one", async () => {
    markers = createChatMarkers();
    markers.apply(settings());
    const before = Object.keys(work()).length;
    expect(before).toBe(7);
    // A warm switch: BB unmounts every row and mounts the other thread's.
    document.body.innerHTML = `${row("thr_b:user-seed:1", "Message")}${row("thr_b:fixture-t1:work-summary:thr_b:command:b1", "Ran 1 command")}${message("thr_b:assistant:kind:assistant|x", "Done.")}`;
    await nextFrame();
    expect(work()).toEqual({ "thr_b:fixture-t1:work-summary:thr_b:command:b1": "summary" });
    // A row element reused under another id is re-read.
    const reused = document.querySelector('[data-timeline-row-id="thr_b:fixture-t1:work-summary:thr_b:command:b1"]')!;
    reused.setAttribute("data-timeline-row-id", "thr_b:assistant:kind:assistant|y");
    await nextFrame();
    expect(work()).toEqual({});
    reused.setAttribute("data-timeline-row-id", "thr_b:delegation:t9:child:thr_b:tool:z1");
    await nextFrame();
    expect(work()).toEqual({ "thr_b:delegation:t9:child:thr_b:tool:z1": "tool" });
    expect(nested()).toEqual({ "thr_b:delegation:t9:child:thr_b:tool:z1": "1" });
  });

  it("does not re-check a message row's subtree for streaming text", async () => {
    markers = createChatMarkers();
    markers.apply(settings());
    const answer = [...document.querySelectorAll("[data-timeline-row-id]")].find((element) => element.getAttribute("data-timeline-row-id") === IDS.answer)!;
    const paragraph = answer.querySelector("p")!;
    const query = vi.spyOn(answer, "querySelector");
    const queryAll = vi.spyOn(answer, "querySelectorAll");
    paragraph.append(" More text.");
    await nextFrame();
    expect(query).not.toHaveBeenCalled();
    expect(queryAll).not.toHaveBeenCalled();
  });

  it("removes every work mark, the observer and a pending frame when the restyle turns off or is disposed", async () => {
    const disconnect = vi.spyOn(MutationObserver.prototype, "disconnect");
    const cancel = vi.spyOn(window, "cancelAnimationFrame");
    markers = createChatMarkers();
    markers.apply(settings());
    expect(anyWorkMark()).toBe(true);
    document.querySelector('[data-detail-scroll-area="summary"]')!.insertAdjacentHTML("beforeend", row(`${T}:command:late`, "Ran late"));
    await Promise.resolve();
    markers.apply(settings({ enabled: false }));
    expect(anyWorkMark()).toBe(false);
    expect(disconnect).toHaveBeenCalled();
    expect(cancel).toHaveBeenCalled();
    await nextFrame();
    expect(anyWorkMark()).toBe(false);
    markers.apply(settings());
    expect(work()[`${T}:command:late`]).toBe("command");
    markers.dispose();
    expect(anyWorkMark()).toBe(false);
  });
});

/** A stand-in for a CSS animation: jsdom has no Web Animations. */
function fakeAnimation(animationName: string) {
  return { animationName, startTime: 1234 as number | null };
}

describe("syncLoaders", () => {
  const stubMotion = (reduce: boolean) =>
    vi.stubGlobal("matchMedia", (query: string) => ({ matches: reduce && query.includes("reduce"), media: query }) as MediaQueryList);

  it("puts the restyle's own animations on one phase, and leaves BB's alone", () => {
    stubMotion(false);
    const ours = fakeAnimation("gnx-chat-drive");
    const bbs = fakeAnimation("shine");
    const element = document.createElement("div");
    const getAnimations = vi.fn(() => [ours, bbs]);
    Object.assign(element, { getAnimations });
    syncLoaders([element]);
    expect(getAnimations).toHaveBeenCalledWith({ subtree: true });
    expect(ours.startTime).toBe(0);
    expect(bbs.startTime).toBe(1234);
  });

  it("does nothing under reduced motion", () => {
    stubMotion(true);
    const ours = fakeAnimation("gnx-chat-drive");
    const element = document.createElement("div");
    const getAnimations = vi.fn(() => [ours]);
    Object.assign(element, { getAnimations });
    syncLoaders([element]);
    expect(getAnimations).not.toHaveBeenCalled();
    expect(ours.startTime).toBe(1234);
  });

  it("syncs a row when it starts running", async () => {
    stubMotion(false);
    const ours = fakeAnimation("gnx-chat-drive");
    const getAnimations = vi.fn(() => [ours]);
    Object.defineProperty(HTMLElement.prototype, "getAnimations", { configurable: true, value: getAnimations });
    try {
      markers = createChatMarkers();
      markers.apply(settings());
      expect(getAnimations).not.toHaveBeenCalled();
      document.querySelector(`[data-timeline-row-id="${IDS.c1}"] .truncate`)!.classList.add("animate-shine");
      await nextFrame();
      expect(getAnimations).toHaveBeenCalledTimes(1);
      expect(ours.startTime).toBe(0);
    } finally {
      delete (HTMLElement.prototype as { getAnimations?: unknown }).getAnimations;
    }
  });
});
