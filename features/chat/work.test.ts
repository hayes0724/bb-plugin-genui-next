// @vitest-environment jsdom
// Work rows in the chat timeline, as BB 0.51 renders them: the controller marks
// each work row with its kind, a delegated agent's rows as nested, and a row
// whose header shows BB's running shimmer as running. Mutations, class changes
// included, are checked once per frame; a thread switch remounts the rows;
// loaders the restyle animates share one phase per period, written once as
// their mark goes on and never read back from the animations; and
// turning the restyle off leaves no mark, observer or frame behind. Work marks
// exist only while a part that reads them shows; a work row's own subtree is
// never scanned again for output streaming into it. A running step's icon
// holder and shining verb are marked for the loader and the shimmer, and BB's
// unread divider and the step after it for the unread marker.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  CHAT_DIM_ATTRIBUTE,
  CHAT_ICON_ATTRIBUTE,
  CHAT_LABEL_ATTRIBUTE,
  CHAT_SHINE_ATTRIBUTE,
  CHAT_UNREAD_ATTRIBUTE,
  CHAT_UNREAD_STEP_ATTRIBUTE,
  CHAT_NESTED_ATTRIBUTE,
  CHAT_ROOT_ATTRIBUTE,
  CHAT_STEP_ATTRIBUTE,
  CHAT_TREE_ATTRIBUTE,
  WORK_PARTS,
  chatVariantAttribute,
  CHAT_RUNNING_ATTRIBUTE,
  CHAT_WORK_ATTRIBUTE,
  createChatMarkers,
  workKind,
  type ChatMarkers,
} from "./markers";
import { DEFAULT_CHAT_SETTINGS, type ChatSettings } from "./model";
import { WORK_IDS, WORK_MARKUP, bundle, lineStep, readStep, unreadDivider, workStep } from "./work.fixture";

/** The controller with a part that shows by default standing in for a part that reads work marks. */
const WORK = { workParts: ["codeChips"] } as const;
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
const anyWorkMark = () =>
  document.querySelector(
    [
      CHAT_WORK_ATTRIBUTE,
      CHAT_NESTED_ATTRIBUTE,
      CHAT_RUNNING_ATTRIBUTE,
      CHAT_STEP_ATTRIBUTE,
      CHAT_DIM_ATTRIBUTE,
      CHAT_LABEL_ATTRIBUTE,
      CHAT_TREE_ATTRIBUTE,
      CHAT_ICON_ATTRIBUTE,
      CHAT_SHINE_ATTRIBUTE,
      CHAT_UNREAD_ATTRIBUTE,
      CHAT_UNREAD_STEP_ATTRIBUTE,
    ]
      .map((attribute) => `[${attribute}]`)
      .join(", "),
  ) !== null;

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
    markers = createChatMarkers(WORK);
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
    markers = createChatMarkers(WORK);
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
    markers = createChatMarkers(WORK);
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
    markers = createChatMarkers(WORK);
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
    markers = createChatMarkers(WORK);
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
    markers = createChatMarkers(WORK);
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

/** Each marked element of `attribute`: its tag, value and the row it belongs to. */
const marked = (attribute: string) =>
  [...document.querySelectorAll(`[${attribute}]`)].map((element) => [
    element.closest("[data-timeline-row-id]")!.getAttribute("data-timeline-row-id"),
    element.tagName.toLowerCase(),
    element.getAttribute(attribute),
    element.textContent!.trim(),
  ]);
const rowOf = (id: string) => [...document.querySelectorAll("[data-timeline-row-id]")].find((element) => element.getAttribute("data-timeline-row-id") === id)!;

describe("step marks", () => {
  beforeEach(() => {
    document.body.innerHTML = WORK_MARKUP;
  });

  it("are read by the work-row parts, which all show by default", () => {
    expect(WORK_PARTS).toEqual(["workRows", "treeLines", "monoLabels", "toolChips", "loader", "shimmer", "unreadMarker"]);
    markers = createChatMarkers();
    markers.apply(settings());
    expect(anyWorkMark()).toBe(true);
  });

  it("mark each step's header with its kind: the button, or a file read's row line", () => {
    markers = createChatMarkers();
    markers.apply(settings());
    expect(marked(CHAT_STEP_ATTRIBUTE).map(([id, tag, kind]) => [id, tag, kind])).toEqual([
      [WORK_IDS.summary, "button", "summary"],
      [WORK_IDS.c1, "button", "command"],
      [WORK_IDS.read, "div", "file-read"],
      [WORK_IDS.task, "button", "delegation"],
      [WORK_IDS.childSummary, "button", "summary"],
      [WORK_IDS.k1, "div", "command"],
      [WORK_IDS.k2, "div", "command"],
      [WORK_IDS.c2, "button", "command"],
    ]);
  });

  it("mark the element BB dims a finished header with: a button's content, or a line step's whole box", () => {
    markers = createChatMarkers();
    markers.apply(settings());
    const dims = [...document.querySelectorAll(`[${CHAT_DIM_ATTRIBUTE}]`)];
    const header = (dim: Element) => dim.querySelector(`[${CHAT_STEP_ATTRIBUTE}]`) ?? dim.closest(`[${CHAT_STEP_ATTRIBUTE}]`);
    expect(dims.map((dim) => [dim.closest("[data-timeline-row-id]")!.getAttribute("data-timeline-row-id"), dim.tagName.toLowerCase(), header(dim)?.tagName.toLowerCase()])).toEqual([
      [WORK_IDS.summary, "span", "button"],
      [WORK_IDS.c1, "span", "button"],
      [WORK_IDS.read, "div", "div"],
      [WORK_IDS.task, "span", "button"],
      [WORK_IDS.childSummary, "span", "button"],
      [WORK_IDS.k1, "div", "div"],
      [WORK_IDS.k2, "div", "div"],
      [WORK_IDS.c2, "span", "button"],
    ]);
    // Each is the element BB puts its opacity class on, finished or not (a running step has none yet).
    for (const dim of dims) {
      const id = dim.closest("[data-timeline-row-id]")!.getAttribute("data-timeline-row-id");
      expect(dim.classList.contains("opacity-40"), id!).toBe(id !== WORK_IDS.c2);
    }
  });

  it("mark each step's detail as code or text by BB's icon for the step, never the verb, the elapsed time or a summary's text", () => {
    markers = createChatMarkers();
    markers.apply(settings());
    expect(marked(CHAT_LABEL_ATTRIBUTE)).toEqual([
      [WORK_IDS.c1, "span", "code", "npm test"],
      [WORK_IDS.read, "span", "code", "README.md"],
      [WORK_IDS.task, "span", "text", "Check the styles"],
      // Inside an agent BB words a command it understands: a listing is a description, a read names its file.
      [WORK_IDS.k1, "span", "text", "files in features"],
      [WORK_IDS.k2, "span", "code", "styles.ts"],
      [WORK_IDS.c2, "span", "code", "sleep 600"],
    ]);
  });

  it.each([
    // A literal: a raw command or tool name, a file read or change, a skill's file, a fetched link.
    ["Terminal", "code"],
    ["FileText", "code"],
    ["EditFile", "code"],
    ["Zap", "code"],
    ["Globe", "code"],
    // A description: a listing, a search, an agent's task, a tool's own glyph, or no icon at all.
    ["Folder", "text"],
    ["Search", "text"],
    ["UserRoundPlus", "text"],
    ["Puzzle", "text"],
    [null, "text"],
  ])("read a detail beside BB's %s icon as %s", (icon, reading) => {
    document.body.innerHTML = lineStep(WORK_IDS.c1, "Ran", "detail", icon ?? "");
    if (icon === null) document.querySelector("[data-icon]")!.remove();
    markers = createChatMarkers();
    markers.apply(settings());
    expect(marked(CHAT_LABEL_ATTRIBUTE)).toEqual([[WORK_IDS.c1, "span", reading, "detail"]]);
  });

  it("never mark a summary's count as a detail, though a running summary's title splits it from the verb", () => {
    // BB 0.51 titles a running summary "Running" + "4 commands" (seen in a running BB).
    document.body.innerHTML = workStep(WORK_IDS.summary, "Running", "4 commands", { running: true, body: bundle(workStep(WORK_IDS.c2, "Running", "sleep 600", { running: true })) });
    markers = createChatMarkers();
    markers.apply(settings());
    expect(marked(CHAT_LABEL_ATTRIBUTE)).toEqual([[WORK_IDS.c2, "span", "text", "sleep 600"]]);
    expect(running()).toEqual([WORK_IDS.summary, WORK_IDS.c2]);
  });

  it("mark a summary's list of steps for the tree line, a scrolling one in an agent too, not an agent's own list, which BB lines already", () => {
    markers = createChatMarkers();
    markers.apply(settings());
    const trees = [...document.querySelectorAll(`[${CHAT_TREE_ATTRIBUTE}]`)];
    expect(trees.map((tree) => [tree.closest("[data-timeline-row-id]")!.getAttribute("data-timeline-row-id"), tree.getAttribute("data-timeline-row-list")])).toEqual([
      [WORK_IDS.summary, "bundle"],
      [WORK_IDS.childSummary, "bundle"],
    ]);
  });

  it("follow a step as it finishes, and a summary as it collapses and opens", async () => {
    markers = createChatMarkers();
    markers.apply(settings());
    // The command finishes: BB re-renders its title without the shimmer.
    const title = rowOf(WORK_IDS.c2).querySelector("span[title]")!;
    title.outerHTML = '<span title="Ran sleep 600"><span class="shrink-0">Ran</span><span class="truncate">sleep 600</span><span class="tabular-nums">10m</span></span>';
    await nextFrame();
    expect(marked(CHAT_LABEL_ATTRIBUTE).at(-1)).toEqual([WORK_IDS.c2, "span", "code", "sleep 600"]);
    expect(running()).toEqual([]);
    // The summary collapses: BB empties its body; then opens again.
    const body = rowOf(WORK_IDS.summary).firstElementChild!.children[1]!.firstElementChild!.firstElementChild!;
    const steps = body.innerHTML;
    body.innerHTML = "";
    await nextFrame();
    expect(document.querySelector(`[${CHAT_TREE_ATTRIBUTE}]`)).toBeNull();
    body.innerHTML = steps;
    await nextFrame();
    expect(document.querySelectorAll(`[${CHAT_TREE_ATTRIBUTE}]`)).toHaveLength(2);
    expect(marked(CHAT_STEP_ATTRIBUTE)).toHaveLength(8);
  });

  it("drop a reused row's step marks when its id stops naming work", async () => {
    document.body.innerHTML = workStep(WORK_IDS.summary, "Ran 1 command", null, { body: bundle(workStep(WORK_IDS.c1, "Ran", "npm test")) });
    markers = createChatMarkers();
    markers.apply(settings());
    const summary = rowOf(WORK_IDS.summary);
    summary.setAttribute("data-timeline-row-id", "thr_w:assistant:kind:assistant|x");
    await nextFrame();
    expect(summary.querySelectorAll(`[${CHAT_STEP_ATTRIBUTE}], [${CHAT_DIM_ATTRIBUTE}], [${CHAT_TREE_ATTRIBUTE}]`)).toHaveLength(2);
    // What is left is the inner step's, which is still a command row.
    expect(marked(CHAT_STEP_ATTRIBUTE)).toEqual([[WORK_IDS.c1, "button", "command", "Rannpm test"]]);
  });

  it("drop a detail's mark when the detail is left as the title's only text", async () => {
    markers = createChatMarkers();
    markers.apply(settings());
    const title = rowOf(WORK_IDS.c1).querySelector("span[title]")!;
    expect(title.children[1]!.hasAttribute(CHAT_LABEL_ATTRIBUTE)).toBe(true);
    // The verb goes; the marked detail is now the title's first and only child.
    title.firstElementChild!.remove();
    await nextFrame();
    expect(title.children).toHaveLength(1);
    expect(title.firstElementChild!.hasAttribute(CHAT_LABEL_ATTRIBUTE)).toBe(false);
  });

  it("drop a summary's tree mark when its row is reused for another kind of step", async () => {
    markers = createChatMarkers();
    markers.apply(settings());
    const summary = rowOf(WORK_IDS.summary);
    const list = summary.querySelector('[data-timeline-row-list="bundle"]')!;
    expect(list.hasAttribute(CHAT_TREE_ATTRIBUTE)).toBe(true);
    summary.setAttribute("data-timeline-row-id", "thr_w:delegation:other");
    await nextFrame();
    expect(summary.getAttribute(CHAT_WORK_ATTRIBUTE)).toBe("delegation");
    expect(list.hasAttribute(CHAT_TREE_ATTRIBUTE)).toBe(false);
  });

  it("put a choice part's value on the root, and take it off with the restyle", () => {
    markers = createChatMarkers();
    markers.apply(settings());
    const root = document.documentElement;
    expect(chatVariantAttribute("toolChips")).toBe("data-gnx-chat-tool-chips");
    expect(root.getAttribute("data-gnx-chat-tool-chips")).toBe("surface");
    expect(root.getAttribute(CHAT_ROOT_ATTRIBUTE)).toContain("toolChips");
    markers.apply(settings({ toolChips: "outline" }));
    expect(root.getAttribute("data-gnx-chat-tool-chips")).toBe("outline");
    markers.apply(settings({ enabled: false }));
    expect(root.hasAttribute("data-gnx-chat-tool-chips")).toBe(false);
    expect(anyWorkMark()).toBe(false);
    markers.apply(settings({ toolChips: "outline" }));
    expect(root.getAttribute("data-gnx-chat-tool-chips")).toBe("outline");
    // Plain is BB's own detail text: the part shows nothing, and owns no attribute.
    markers.apply(settings({ toolChips: "plain" }));
    expect(root.hasAttribute("data-gnx-chat-tool-chips")).toBe(false);
    expect(root.getAttribute(CHAT_ROOT_ATTRIBUTE)).not.toContain("toolChips");
    markers.apply(settings());
    markers.dispose();
    expect(root.hasAttribute("data-gnx-chat-tool-chips")).toBe(false);
    expect(anyWorkMark()).toBe(false);
  });

  it("are not set while every work-row part is off or plain, though other parts show", () => {
    const observe = vi.spyOn(MutationObserver.prototype, "observe");
    markers = createChatMarkers();
    markers.apply(settings({ workRows: false, treeLines: false, monoLabels: false, toolChips: "plain", loader: "bb", shimmer: false, unreadMarker: false }));
    expect(anyWorkMark()).toBe(false);
    expect(observe.mock.calls.at(-1)![1]).toEqual({ childList: true, subtree: true });
    expect(document.documentElement.getAttribute(CHAT_ROOT_ATTRIBUTE)).toBe("promptBar mergedBanners approvalCard userBubbles codeChips messageActions selectionPill");
    // Any one of them brings the marks back.
    for (const patch of [{ workRows: true }, { treeLines: true }, { monoLabels: true }, { toolChips: "outline" as const }, { loader: "orbit" as const }, { shimmer: true }, { unreadMarker: true }]) {
      markers.apply(settings({ workRows: false, treeLines: false, monoLabels: false, toolChips: "plain", loader: "bb", shimmer: false, unreadMarker: false, ...patch }));
      expect(anyWorkMark(), JSON.stringify(patch)).toBe(true);
      markers.apply(settings({ workRows: false, treeLines: false, monoLabels: false, toolChips: "plain", loader: "bb", shimmer: false, unreadMarker: false }));
      expect(anyWorkMark(), JSON.stringify(patch)).toBe(false);
    }
  });
});

describe("work marks follow the parts that read them", () => {
  it("marks nothing and watches no attribute while no part that reads work marks shows", async () => {
    const observe = vi.spyOn(MutationObserver.prototype, "observe");
    markers = createChatMarkers({ workParts: [] });
    markers.apply(settings());
    expect(anyWorkMark()).toBe(false);
    expect(observe).toHaveBeenCalledTimes(1);
    expect(observe.mock.calls[0]![1]).toEqual({ childList: true, subtree: true });
    document.querySelector(`[data-timeline-row-id="${IDS.c1}"] .truncate`)!.classList.add("animate-shine");
    document.querySelector('[data-detail-scroll-area="summary"]')!.insertAdjacentHTML("beforeend", row(`${T}:command:late`, "Ran late"));
    await nextFrame();
    expect(anyWorkMark()).toBe(false);
  });

  it("drops the marks and the attribute watch when the reading part turns off, and brings both back", async () => {
    const observe = vi.spyOn(MutationObserver.prototype, "observe");
    markers = createChatMarkers(WORK);
    markers.apply(settings());
    expect(anyWorkMark()).toBe(true);
    expect(observe.mock.calls.at(-1)![1]).toMatchObject({ attributes: true });
    markers.apply(settings({ codeChips: false }));
    expect(anyWorkMark()).toBe(false);
    expect(observe.mock.calls.at(-1)![1]).toEqual({ childList: true, subtree: true });
    // Rows added while the marks are off are found when they come back.
    document.querySelector('[data-detail-scroll-area="summary"]')!.insertAdjacentHTML("beforeend", row(`${T}:command:late`, "Ran late"));
    await nextFrame();
    expect(anyWorkMark()).toBe(false);
    markers.apply(settings());
    expect(work()[`${T}:command:late`]).toBe("command");
    expect(observe.mock.calls.at(-1)![1]).toMatchObject({ attributes: true });
  });
});

describe("work row cost", () => {
  /** A running command whose output streams into its body, `lines` lines long already. */
  function streaming(lines: number): { row: Element; output: Element; verb: Element } {
    const output = Array.from({ length: lines }, (_, index) => `<div>line ${index}</div>`).join("");
    document.body.innerHTML = row(IDS.c1, "sleep 600", { running: true, body: `<div class="font-mono">${output}</div>` });
    const element = document.querySelector(`[data-timeline-row-id="${IDS.c1}"]`)!;
    return { row: element, output: element.querySelector(".font-mono")!, verb: element.querySelector(".animate-shine")! };
  }

  /** Every element the controller's selector scans visit, by the scope each starts from. */
  function countScans() {
    const scopes: Element[] = [];
    let visited = 0;
    const original = Element.prototype.querySelectorAll;
    const original1 = Element.prototype.querySelector;
    vi.spyOn(Element.prototype, "querySelectorAll").mockImplementation(function (this: Element, selector: string) {
      scopes.push(this);
      visited += this.getElementsByTagName("*").length;
      return original.call(this, selector);
    } as typeof original);
    vi.spyOn(Element.prototype, "querySelector").mockImplementation(function (this: Element, selector: string) {
      scopes.push(this);
      visited += this.getElementsByTagName("*").length;
      return original1.call(this, selector);
    } as typeof original1);
    return { scopes, visited: () => visited };
  }

  /** Ten frames of a streaming command: a line of output and a shimmer toggle each. */
  async function stream(target: { output: Element; verb: Element }): Promise<void> {
    for (let frame = 0; frame < 10; frame += 1) {
      target.output.insertAdjacentHTML("beforeend", `<div>more ${frame}</div>`);
      target.verb.classList.toggle("animate-shine");
      await nextFrame();
    }
  }

  it("never scans a work row's subtree while its output streams or its shimmer toggles", async () => {
    const target = streaming(200);
    markers = createChatMarkers(WORK);
    markers.apply(settings());
    const scans = countScans();
    await stream(target);
    expect(scans.scopes.filter((scope) => scope === target.row || scope.contains(target.output))).toEqual([]);
    // The run state still follows the shimmer: ten toggles end where it started.
    expect(running()).toEqual([IDS.c1]);
  });

  it("costs the same per frame whatever the size of the row's output", async () => {
    const visitedFor = async (lines: number) => {
      const target = streaming(lines);
      markers?.dispose();
      markers = createChatMarkers(WORK);
      markers.apply(settings());
      const scans = countScans();
      await stream(target);
      vi.restoreAllMocks();
      return scans.visited();
    };
    const small = await visitedFor(10);
    // Large enough to show a scan, small enough to stay well under 1.5 s on a busy run.
    const large = await visitedFor(1000);
    expect(large).toBe(small);
    // Ten frames, each scanning one added line and the header's few elements.
    expect(large).toBeLessThanOrEqual(10 * 20);
  });

  it("does not wake for class changes outside the run state", async () => {
    markers = createChatMarkers(WORK);
    markers.apply(settings());
    const sidebar = document.createElement("nav");
    sidebar.innerHTML = Array.from({ length: 50 }, (_, index) => `<a href="#${index}" class="link">${index}</a>`).join("");
    document.body.append(sidebar);
    await nextFrame();
    const frames = vi.spyOn(window, "requestAnimationFrame");
    const closest = vi.spyOn(Element.prototype, "closest");
    for (const link of sidebar.querySelectorAll("a")) link.classList.toggle("active");
    // Inside a work row too: a class change that is not the shimmer.
    document.querySelector(`[data-timeline-row-id="${IDS.c1}"] button`)!.classList.toggle("hover");
    await Promise.resolve();
    await Promise.resolve();
    expect(frames).not.toHaveBeenCalled();
    expect(closest).not.toHaveBeenCalled();
  });
});

describe("running step marks", () => {
  /** The rows whose icon holder, and whose verb, carry the marks: [row id, the verb's text]. */
  const runningParts = () => ({
    icon: [...document.querySelectorAll(`[${CHAT_ICON_ATTRIBUTE}]`)].map((element) => element.closest("[data-timeline-row-id]")!.getAttribute("data-timeline-row-id")),
    shine: [...document.querySelectorAll(`[${CHAT_SHINE_ATTRIBUTE}]`)].map((element) => [element.closest("[data-timeline-row-id]")!.getAttribute("data-timeline-row-id"), element.textContent]),
  });
  beforeEach(() => {
    document.body.innerHTML = WORK_MARKUP;
  });

  it("mark the running step's icon holder and its shining verb, from its own header only", () => {
    markers = createChatMarkers();
    markers.apply(settings());
    expect(runningParts()).toEqual({ icon: [WORK_IDS.c2], shine: [[WORK_IDS.c2, "Running"]] });
    // The holder is the span around the icon and the title, so the loader takes the icon's place.
    const holder = document.querySelector(`[${CHAT_ICON_ATTRIBUTE}]`)!;
    expect(holder.querySelector(":scope > [data-icon]")?.getAttribute("data-icon")).toBe("Terminal");
    expect(holder.querySelector(":scope > span[title]")).not.toBeNull();
  });

  it("follow a step as it finishes, as another starts, and as BB re-renders the verb in place", async () => {
    markers = createChatMarkers();
    markers.apply(settings());
    const rowOf = (id: string) => document.querySelector(`[data-timeline-row-id="${id}"]`)!;
    // The verb is re-rendered while still running: the new element carries the mark, and only it.
    const verb = rowOf(WORK_IDS.c2).querySelector(".animate-shine")!;
    verb.insertAdjacentHTML("afterend", '<span class="shrink-0 animate-shine">Running</span>');
    verb.classList.remove("animate-shine");
    await nextFrame();
    expect(runningParts()).toEqual({ icon: [WORK_IDS.c2], shine: [[WORK_IDS.c2, "Running"]] });
    expect(verb.hasAttribute(CHAT_SHINE_ATTRIBUTE)).toBe(false);
    // It finishes: BB re-renders its title without the shine.
    rowOf(WORK_IDS.c2).querySelector("span[title]")!.outerHTML = '<span title="Ran sleep 600"><span class="shrink-0">Ran</span><span class="truncate">sleep 600</span></span>';
    await nextFrame();
    expect(runningParts()).toEqual({ icon: [], shine: [] });
    // Another starts: BB adds the shine to an existing verb.
    rowOf(WORK_IDS.c1).querySelector("span[title] > span")!.classList.add("animate-shine");
    await nextFrame();
    expect(runningParts()).toEqual({ icon: [WORK_IDS.c1], shine: [[WORK_IDS.c1, "Ran"]] });
  });

  it("are set while any work-row part shows, and go with the last of them", () => {
    markers = createChatMarkers();
    const off = { workRows: false, treeLines: false, monoLabels: false, toolChips: "plain", loader: "bb", shimmer: false, unreadMarker: false } as const;
    markers.apply(settings({ ...off, loader: "dots" }));
    expect(runningParts().icon).toEqual([WORK_IDS.c2]);
    markers.apply(settings(off));
    expect(runningParts()).toEqual({ icon: [], shine: [] });
  });
});

/**
 * BB's two forms of the running shimmer on a verb: 0.51's class, and 0.52's motion hook, whose
 * data-motion="shine" and class bb-motion-shine BB sets and drops together (seen in BB 0.52's client).
 */
const SHINE_FORMS = {
  "0.51": {
    on: (verb: Element) => verb.classList.add("animate-shine"),
    off: (verb: Element) => verb.classList.remove("animate-shine"),
  },
  "0.52": {
    on: (verb: Element) => {
      verb.classList.add("bb-motion-shine");
      verb.setAttribute("data-motion", "shine");
    },
    off: (verb: Element) => {
      verb.classList.remove("bb-motion-shine");
      verb.removeAttribute("data-motion");
    },
  },
} as const;

describe.each(Object.entries(SHINE_FORMS))("the running shimmer as BB %s renders it", (_, form) => {
  const verbOf = (id: string) => document.querySelector(`[data-timeline-row-id="${id}"] span[title] > span`)!;
  const parts = () => ({
    running: running(),
    icon: [...document.querySelectorAll(`[${CHAT_ICON_ATTRIBUTE}]`)].map((element) => element.closest("[data-timeline-row-id]")!.getAttribute("data-timeline-row-id")),
    shine: [...document.querySelectorAll(`[${CHAT_SHINE_ATTRIBUTE}]`)].map((element) => element.closest("[data-timeline-row-id]")!.getAttribute("data-timeline-row-id")),
  });
  beforeEach(() => {
    // The fixture's steps with no verb shining; each row puts BB's form on the ones it runs.
    document.body.innerHTML = WORK_MARKUP;
    verbOf(WORK_IDS.c2).classList.remove("animate-shine");
  });

  it("marks a step running, its icon holder for the loader and its verb for the shimmer, from its own header", async () => {
    form.on(verbOf(WORK_IDS.c2));
    markers = createChatMarkers(WORK);
    markers.apply(settings());
    expect(parts()).toEqual({ running: [WORK_IDS.c2], icon: [WORK_IDS.c2], shine: [WORK_IDS.c2] });
  });

  it("follows the shimmer as it goes from one step and comes to another", async () => {
    form.on(verbOf(WORK_IDS.c2));
    markers = createChatMarkers(WORK);
    markers.apply(settings());
    form.off(verbOf(WORK_IDS.c2));
    await nextFrame();
    expect(parts()).toEqual({ running: [], icon: [], shine: [] });
    form.on(verbOf(WORK_IDS.c1));
    await nextFrame();
    expect(parts()).toEqual({ running: [WORK_IDS.c1], icon: [WORK_IDS.c1], shine: [WORK_IDS.c1] });
  });

  it("checks a verb again only when its shimmer comes or goes, not on another class change", async () => {
    form.on(verbOf(WORK_IDS.c2));
    markers = createChatMarkers(WORK);
    markers.apply(settings());
    // A mark taken away by hand shows whether the row was checked again.
    verbOf(WORK_IDS.c2).removeAttribute(CHAT_SHINE_ATTRIBUTE);
    verbOf(WORK_IDS.c2).classList.add("opacity-70");
    await nextFrame();
    expect(parts().shine).toEqual([]);
    form.off(verbOf(WORK_IDS.c2));
    form.on(verbOf(WORK_IDS.c2));
    await nextFrame();
    expect(parts().shine).toEqual([WORK_IDS.c2]);
  });
});

describe("the running shimmer, BB 0.52's motion hook", () => {
  it("is the hook's data-motion: another motion is no shimmer, the attribute changing alone is checked, and another motion changing is not", async () => {
    document.body.innerHTML = WORK_MARKUP;
    const verb = document.querySelector(`[data-timeline-row-id="${WORK_IDS.c2}"] span[title] > span`)!;
    verb.classList.remove("animate-shine");
    verb.setAttribute("data-motion", "pulse");
    markers = createChatMarkers(WORK);
    markers.apply(settings());
    expect(running()).toEqual([]);
    verb.setAttribute("data-motion", "shine");
    await nextFrame();
    expect(running()).toEqual([WORK_IDS.c2]);
    verb.setAttribute("data-motion", "sweep");
    await nextFrame();
    expect(running()).toEqual([]);
    // Another motion in the row changing (its icon's pulse to a spin) does not check the row again.
    verb.setAttribute("data-motion", "shine");
    const icon = document.querySelector(`[data-timeline-row-id="${WORK_IDS.c2}"] [data-icon]`)!;
    icon.setAttribute("data-motion", "pulse");
    await nextFrame();
    verb.removeAttribute(CHAT_SHINE_ATTRIBUTE);
    icon.setAttribute("data-motion", "spin");
    await nextFrame();
    expect(verb.hasAttribute(CHAT_SHINE_ATTRIBUTE)).toBe(false);
  });
});

describe("unread marker", () => {
  const DIVIDER = '[data-timeline-window-key^="divider:"]';
  /** A timeline: BB's window items as siblings, the divider just before the first unread row. */
  const timeline = (items: string) => `<div data-timeline-items="">${items}</div>`;
  const C1 = workStep(WORK_IDS.c1, "Ran", "npm test", { icon: "Terminal" });
  const C2 = workStep(WORK_IDS.c2, "Ran", "npm run lint", { icon: "Terminal" });
  const ANSWER = message(IDS.answer, "All checks pass.");
  /** What carries the marks: the divider's key, and the row of the marked span and what holds it (a button or a line). */
  const unread = () => ({
    divider: [...document.querySelectorAll(`[${CHAT_UNREAD_ATTRIBUTE}]`)].map((element) => element.getAttribute("data-timeline-window-key")),
    header: [...document.querySelectorAll(`[${CHAT_UNREAD_STEP_ATTRIBUTE}]`)].map((element) => [
      element.closest("[data-timeline-row-id]")!.getAttribute("data-timeline-row-id"),
      element.parentElement!.tagName === "BUTTON" ? "in button" : "in line",
    ]),
  });
  const none = { divider: [], header: [] };
  const on = (id: string = WORK_IDS.c1) => ({ divider: ["divider:d"], header: [[id, "in button"]] });

  it("marks the divider and the span holding the icon and title in the next step's button, which keeps its full width", () => {
    document.body.innerHTML = timeline(`${ANSWER}${unreadDivider("d")}${C1}${C2}`);
    markers = createChatMarkers();
    markers.apply(settings());
    expect(unread()).toEqual(on());
    // "New" goes after the span with the icon and title, inside the button, and outside the span BB fades.
    const span = document.querySelector(`[${CHAT_UNREAD_STEP_ATTRIBUTE}]`)!;
    expect(span.firstElementChild!.querySelector(":scope > span[title]")).not.toBeNull();
    expect(span.firstElementChild!.hasAttribute("data-gnx-chat-dim")).toBe(true);
    expect(span.hasAttribute("data-gnx-chat-dim")).toBe(false);
  });

  it("marks the same span in a file read's line, which has no button", () => {
    document.body.innerHTML = timeline(`${unreadDivider("d")}${readStep(WORK_IDS.read, "README.md")}`);
    markers = createChatMarkers();
    markers.apply(settings());
    expect(unread()).toEqual({ divider: ["divider:d"], header: [[WORK_IDS.read, "in line"]] });
  });

  it("leaves BB's divider before a message, and a lone divider at the end", () => {
    document.body.innerHTML = timeline(`${C1}${unreadDivider("d")}${ANSWER}`);
    markers = createChatMarkers();
    markers.apply(settings());
    expect(unread()).toEqual(none);
    document.body.innerHTML = timeline(`${C1}${unreadDivider("d")}`);
    markers.apply(settings({ unreadMarker: false }));
    markers.apply(settings());
    expect(unread()).toEqual(none);
  });

  it("follows the divider and the row after it as BB moves, removes and re-renders them", async () => {
    document.body.innerHTML = timeline(`${ANSWER}${unreadDivider("d")}${C1}${C2}`);
    markers = createChatMarkers();
    markers.apply(settings());
    const list = document.querySelector("[data-timeline-items]")!;
    const divider = () => document.querySelector(DIVIDER)!;
    const rowOf = (id: string) => document.querySelector(`[data-timeline-row-id="${id}"]`)!;
    // A message arrives between the divider and the step: BB's divider stays.
    divider().insertAdjacentHTML("afterend", message(`${T}:assistant:late`, "One more thing."));
    await nextFrame();
    expect(unread()).toEqual(none);
    // It goes again.
    rowOf(`${T}:assistant:late`).remove();
    await nextFrame();
    expect(unread()).toEqual(on());
    // The divider moves down a row: BB removes it and inserts it before the next.
    const moved = divider();
    moved.remove();
    rowOf(WORK_IDS.c2).before(moved);
    await nextFrame();
    expect(unread()).toEqual(on(WORK_IDS.c2));
    // The step's header is re-rendered: the new one is marked, the old is gone.
    const box = rowOf(WORK_IDS.c2).firstElementChild!;
    const old = box.firstElementChild!;
    const oldSpan = old.querySelector(`[${CHAT_UNREAD_STEP_ATTRIBUTE}]`)!;
    old.outerHTML = old.outerHTML.replaceAll("npm run lint", "npm run lint --fix").replace(` ${CHAT_UNREAD_STEP_ATTRIBUTE}=""`, "");
    await nextFrame();
    expect(unread()).toEqual(on(WORK_IDS.c2));
    expect(document.querySelector(`[${CHAT_UNREAD_STEP_ATTRIBUTE}]`)!.textContent).toContain("npm run lint --fix");
    expect(oldSpan.isConnected || oldSpan.hasAttribute(CHAT_UNREAD_STEP_ATTRIBUTE)).toBe(false);
    // A reused row's id turns from a message into a step.
    rowOf(WORK_IDS.c2).remove();
    list.insertAdjacentHTML("beforeend", workStep(`${T}:assistant:reused`, "Ran", "ls", { icon: "Terminal" }));
    await nextFrame();
    expect(unread()).toEqual(none);
    rowOf(`${T}:assistant:reused`).setAttribute("data-timeline-row-id", `${T}:command:reused`);
    await nextFrame();
    expect(unread()).toEqual(on(`${T}:command:reused`));
    // BB drops the divider once the thread is read.
    divider().remove();
    await nextFrame();
    expect(unread()).toEqual(none);
  });

  it("follows BB's divider in the task that moves it, before any frame: from the step to a reply after it, and back", async () => {
    document.body.innerHTML = timeline(`${ANSWER}${unreadDivider("d")}${C1}`);
    markers = createChatMarkers();
    markers.apply(settings());
    expect(unread()).toEqual(on());
    // No frame runs from here on: what is marked is what the next painted frame shows.
    const frames = vi.fn(() => 0);
    vi.stubGlobal("requestAnimationFrame", frames);
    const list = document.querySelector("[data-timeline-items]")!;
    const divider = document.querySelector(DIVIDER)!;
    const rowOf = (id: string) => document.querySelector(`[data-timeline-row-id="${id}"]`)!;
    // A follow-up turn ends: its reply follows the step, and BB moves the same divider before it.
    const reply = `${T}:assistant:reply`;
    list.insertAdjacentHTML("beforeend", message(reply, "Done."));
    divider.remove();
    rowOf(reply).before(divider);
    await Promise.resolve();
    expect(unread()).toEqual(none);
    expect(divider.hasAttribute(CHAT_UNREAD_ATTRIBUTE)).toBe(false);
    // And back before the step.
    divider.remove();
    rowOf(WORK_IDS.c1).before(divider);
    await Promise.resolve();
    expect(unread()).toEqual(on());
  });

  it("marks the new thread's divider after a thread switch, and lets go of the old one's", async () => {
    document.body.innerHTML = timeline(`${unreadDivider("d")}${C1}`);
    markers = createChatMarkers();
    markers.apply(settings());
    const old = document.querySelector(DIVIDER)!;
    document.body.innerHTML = timeline(`${C1}${unreadDivider("e")}${C2}`);
    await nextFrame();
    expect(unread()).toEqual({ divider: ["divider:e"], header: [[WORK_IDS.c2, "in button"]] });
    expect(old.isConnected).toBe(false);
    // A switch to a thread with nothing unread leaves no mark.
    document.body.innerHTML = timeline(`${C1}${C2}`);
    await nextFrame();
    expect(unread()).toEqual(none);
  });

  it("lets go of a divider and header that leave inside a larger removal, and marks them again if they come back", async () => {
    document.body.innerHTML = `<section>${timeline(`${unreadDivider("d")}${C1}`)}</section>`;
    markers = createChatMarkers();
    markers.apply(settings());
    const panel = document.querySelector("section")!;
    const divider = document.querySelector(DIVIDER)!;
    panel.remove();
    // Any later frame notices: here, an unrelated element arrives.
    document.body.insertAdjacentHTML("beforeend", "<p>elsewhere</p>");
    await nextFrame();
    expect(divider.hasAttribute(CHAT_UNREAD_ATTRIBUTE)).toBe(false);
    expect(panel.querySelector(`[${CHAT_UNREAD_STEP_ATTRIBUTE}]`)).toBeNull();
    document.body.append(panel);
    await nextFrame();
    expect(unread()).toEqual(on());
  });

  it("drops its marks when the part turns off or the restyle does, and marks again when it is back", () => {
    document.body.innerHTML = timeline(`${unreadDivider("d")}${C1}`);
    markers = createChatMarkers();
    markers.apply(settings());
    expect(unread()).toEqual(on());
    markers.apply(settings({ unreadMarker: false }));
    expect(unread()).toEqual(none);
    // The other work marks stay.
    expect(anyWorkMark()).toBe(true);
    markers.apply(settings());
    expect(unread()).toEqual(on());
    markers.apply(settings({ enabled: false }));
    expect(unread()).toEqual(none);
    markers.apply(settings());
    expect(unread()).toEqual(on());
    markers.dispose();
    expect(unread()).toEqual(none);
  });

  it("reads the page's dividers only on a frame that touched one or the row after one, and never uses :has()", async () => {
    const output = Array.from({ length: 200 }, (_, index) => `<div>line ${index}</div>`).join("");
    const running = workStep(WORK_IDS.c2, "Running", "sleep 600", { icon: "Terminal", running: true, body: `<div class="font-mono">${output}</div>` });
    document.body.innerHTML = timeline(`${unreadDivider("d")}${C1}${running}`);
    markers = createChatMarkers();
    markers.apply(settings());
    /** Every selector the controller asks for, and whether it asked the whole page. */
    const asked: { selector: string; page: boolean }[] = [];
    const record = (target: Element | Document, name: "querySelector" | "querySelectorAll" | "matches" | "closest") => {
      const methods = target as unknown as Record<string, (selector: string) => unknown>;
      const original = methods[name]!;
      vi.spyOn(methods, name).mockImplementation(function (this: Element | Document, selector: string) {
        asked.push({ selector, page: this instanceof Document });
        return original.call(this, selector);
      });
    };
    for (const name of ["querySelector", "querySelectorAll", "matches", "closest"] as const) record(Element.prototype, name);
    for (const name of ["querySelector", "querySelectorAll"] as const) record(Document.prototype, name);
    const pageReads = () => asked.filter(({ selector, page }) => page && selector === DIVIDER).length;
    // Ten frames of output streaming into the running step, and its shine toggling.
    const outputBox = document.querySelector(".font-mono")!;
    const verb = document.querySelector(".animate-shine")!;
    asked.length = 0;
    for (let frame = 0; frame < 10; frame += 1) {
      outputBox.insertAdjacentHTML("beforeend", `<div>more ${frame}</div>`);
      verb.classList.toggle("animate-shine");
      await nextFrame();
    }
    // Each frame asks only whether its added line holds a divider; the page's dividers are never read.
    expect(pageReads()).toBe(0);
    expect(asked.filter(({ selector, page }) => !page && selector === DIVIDER)).toHaveLength(10);
    // The row after the divider changes: one read of the page's dividers.
    document.querySelector(`[data-timeline-row-id="${WORK_IDS.c1}"] span[title] > span`)!.classList.add("animate-shine");
    await nextFrame();
    expect(pageReads()).toBe(1);
    expect(asked.some(({ selector }) => selector.includes(":has("))).toBe(false);
    expect(unread()).toEqual(on());
  });
});

describe("loader phase", () => {
  const PHASES = ["--gnx-chat-phase-650", "--gnx-chat-phase-950", "--gnx-chat-phase-1400"];
  /** The document timeline's time, standing in for the frame's: jsdom has none. */
  const timeline = { currentTime: 10_000 as number | null };
  const holderOf = (id: string) => document.querySelector(`[data-timeline-row-id="${id}"] button > span > span`) as HTMLElement;
  /** A holder's phase per period, in PHASES order ("" when unset). */
  const phaseOf = (id: string) => PHASES.map((name) => holderOf(id).style.getPropertyValue(name));
  const start = (id: string) => document.querySelector(`[data-timeline-row-id="${id}"] .truncate`)!.classList.add("animate-shine");
  /** Where a loader of `period` that started at `start` with the delay written is in its cycle at timeline time `now`. */
  const cyclePoint = (now: number, start: number, value: string, period: number) => (((now - start - Number.parseFloat(value)) % period) + period) % period;
  let getAnimations: ReturnType<typeof vi.fn>;
  beforeEach(() => {
    timeline.currentTime = 10_000;
    Object.defineProperty(document, "timeline", { configurable: true, value: timeline });
    getAnimations = vi.fn(() => []);
    Object.defineProperty(Element.prototype, "getAnimations", { configurable: true, value: getAnimations });
  });
  afterEach(() => {
    delete (document as { timeline?: unknown }).timeline;
    delete (Element.prototype as { getAnimations?: unknown }).getAnimations;
  });

  it("writes every period's phase on a step's icon holder in the frame its loader mark goes on, and never reads animations", async () => {
    markers = createChatMarkers(WORK);
    markers.apply(settings());
    expect(phaseOf(IDS.c1)).toEqual(["", "", ""]);
    start(IDS.c1);
    await nextFrame();
    expect(holderOf(IDS.c1).hasAttribute(CHAT_ICON_ATTRIBUTE)).toBe(true);
    expect(phaseOf(IDS.c1)).toEqual(["-250ms", "-500ms", "-200ms"]);
    // A loader started frames later lands on the same point of each cycle.
    timeline.currentTime = 10_333;
    start(IDS.read);
    await nextFrame();
    for (const [index, period] of [650, 950, 1400].entries()) {
      expect(cyclePoint(12_000, 10_333, phaseOf(IDS.read)[index]!, period), String(period)).toBe(cyclePoint(12_000, 10_000, phaseOf(IDS.c1)[index]!, period));
    }
    expect(getAnimations).not.toHaveBeenCalled();
  });

  it("writes no phase on a re-mark while the row streams, nor while it keeps running", async () => {
    document.body.innerHTML = workStep(WORK_IDS.c2, "Running", "sleep 600", { icon: "Terminal", running: true, body: '<div class="font-mono"></div>' });
    markers = createChatMarkers(WORK);
    markers.apply(settings());
    await nextFrame();
    const written = phaseOf(WORK_IDS.c2);
    expect(written).toEqual(["-250ms", "-500ms", "-200ms"]);
    const setProperty = vi.spyOn(CSSStyleDeclaration.prototype, "setProperty");
    for (let frame = 0; frame < 5; frame += 1) {
      timeline.currentTime = 10_000 + 97 * (frame + 1);
      document.querySelector(".font-mono")!.insertAdjacentHTML("beforeend", `<div>line ${frame}</div>`);
      document.querySelector(`[data-timeline-row-id="${WORK_IDS.c2}"] button`)!.setAttribute("aria-expanded", frame % 2 === 0 ? "true" : "false");
      await nextFrame();
    }
    expect(setProperty).not.toHaveBeenCalled();
    expect(phaseOf(WORK_IDS.c2)).toEqual(written);
  });

  it("rewrites only the period whose animations restart: another loader period, the loader back on, the shimmer back on", async () => {
    markers = createChatMarkers(WORK);
    markers.apply(settings());
    start(IDS.c1);
    await nextFrame();
    const [pixels, orbit, shimmer] = phaseOf(IDS.c1);
    const at = async (time: number, patch: Partial<ChatSettings>) => {
      timeline.currentTime = time;
      markers!.apply(settings(patch));
      await nextFrame();
      return phaseOf(IDS.c1);
    };
    // Orbit: its own period only.
    expect(await at(20_000, { loader: "orbit" })).toEqual([pixels, "-50ms", shimmer]);
    // Dots after orbit: the pixels' period.
    expect(await at(30_100, { loader: "dots" })).toEqual(["-200ms", "-50ms", shimmer]);
    // Drive after dots shares the period and the animations: nothing.
    expect(await at(31_000, { loader: "drive" })).toEqual(["-200ms", "-50ms", shimmer]);
    // BB's icon, then drive again: the pixels' period restarts.
    await at(32_000, { loader: "bb" });
    expect(await at(33_000, { loader: "drive" })).toEqual(["-500ms", "-50ms", shimmer]);
    // The shimmer off, then on: its period alone.
    await at(34_000, { shimmer: false });
    expect(await at(35_000, { shimmer: true })).toEqual(["-500ms", "-50ms", "0ms"]);
    expect(orbit).not.toBe("-50ms");
  });

  it("gives a verb re-rendered in place a fresh shimmer phase and leaves the loader's", async () => {
    markers = createChatMarkers(WORK);
    markers.apply(settings());
    start(IDS.c1);
    await nextFrame();
    const before = phaseOf(IDS.c1);
    timeline.currentTime = 10_500;
    const verb = document.querySelector(`[data-timeline-row-id="${IDS.c1}"] .animate-shine`)!;
    verb.replaceWith(verb.cloneNode(true));
    document.querySelector(`[data-timeline-row-id="${IDS.c1}"] .animate-shine`)!.removeAttribute(CHAT_SHINE_ATTRIBUTE);
    await nextFrame();
    expect(phaseOf(IDS.c1)).toEqual([before[0], before[1], "-700ms"]);
  });

  it("drops the properties when the step finishes and when the work marks go, leaving no style attribute", async () => {
    markers = createChatMarkers(WORK);
    markers.apply(settings());
    start(IDS.c1);
    start(IDS.read);
    await nextFrame();
    document.querySelector(`[data-timeline-row-id="${IDS.c1}"] .animate-shine`)!.classList.remove("animate-shine");
    await nextFrame();
    expect([phaseOf(IDS.c1), holderOf(IDS.c1).hasAttribute("style")]).toEqual([["", "", ""], false]);
    expect(phaseOf(IDS.read)[0]).not.toBe("");
    markers.apply(settings({ enabled: false }));
    expect([phaseOf(IDS.read), holderOf(IDS.read).hasAttribute("style")]).toEqual([["", "", ""], false]);
  });

  it("forgets a holder that left the page, and waits for a frame with a timeline time", async () => {
    markers = createChatMarkers(WORK);
    markers.apply(settings());
    timeline.currentTime = null;
    start(IDS.c1);
    await nextFrame();
    expect(phaseOf(IDS.c1)).toEqual(["", "", ""]);
    // The next frame with a time writes it.
    timeline.currentTime = 10_000;
    document.body.insertAdjacentHTML("beforeend", "<p>elsewhere</p>");
    await nextFrame();
    expect(phaseOf(IDS.c1)).toEqual(["-250ms", "-500ms", "-200ms"]);
    // A holder that left: a restart later writes the page's holders only.
    start(IDS.read);
    await nextFrame();
    const gone = holderOf(IDS.c1);
    gone.closest("[data-timeline-row-id]")!.remove();
    await nextFrame();
    timeline.currentTime = 20_000;
    markers.apply(settings({ loader: "orbit" }));
    await nextFrame();
    expect(gone.style.getPropertyValue("--gnx-chat-phase-950")).toBe("-500ms");
    expect(phaseOf(IDS.read)[1]).toBe("-50ms");
  });
});
