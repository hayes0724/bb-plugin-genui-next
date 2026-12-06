// @vitest-environment jsdom
// The chat marker controller on BB's markup: which elements it marks, that it
// batches mutations into one pass per frame, and that turning a part or the
// feature off, or disposing, leaves no mark, style, observer or frame behind.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  CHAT_APPROVAL_ATTRIBUTE,
  CHAT_BANNERS_ATTRIBUTE,
  CHAT_CODE_ATTRIBUTE,
  CHAT_ACTIONS_ATTRIBUTE,
  CHAT_PROMPT_ATTRIBUTE,
  CHAT_ROOT_ATTRIBUTE,
  CHAT_SELECTION_ATTRIBUTE,
  CHAT_STYLE_ATTRIBUTE,
  CHAT_USER_ATTRIBUTE,
  chatVariantAttribute,
  createChatMarkers,
  type ChatMarkers,
} from "./markers";
import { CHAT_PARTS, CHAT_PART_OFF, DEFAULT_CHAT_SETTINGS, type ChatPart, type ChatSettings } from "./model";

/**
 * The same snippet three ways, as BB 0.51 renders each: a message body in a
 * timeline row's message column (with a code block), a Markdown file preview
 * in the side panel, and a plan-review card (in a timeline row, outside any
 * message column). Only the message is chat. Then a user's message, an
 * assistant's message holding rounded cards (which are not user bubbles), and the
 * prompt box with its banner stack: a background-commands banner and an
 * approval card, and a question card nested inside a child-threads banner,
 * which BB draws inline and which stays BB's.
 */
const SNIPPET = '<p>Run <code class="rounded bg-muted/70 px-1.5 py-0.5 font-mono text-xs">npm test</code> first.</p>';
const MESSAGE = `
  <div data-timeline-row-id="row-1">
    <div data-message-column>
      <div data-markdown-preview>
        ${SNIPPET}
        <pre class="bb-code-highlight"><code class="font-mono text-xs language-ts">const a = 1;</code></pre>
      </div>
      <div class="relative w-full h-5"><div class="absolute top-0 flex w-max items-center gap-2 left-0 -ml-1">
        <div id="actions-row" class="flex max-w-full items-center gap-2 overflow-hidden">
          <button type="button" aria-label="Copy message"></button>
          <button type="button" aria-label="Message actions" aria-haspopup="menu"></button>
        </div>
      </div></div>
    </div>
  </div>
  <div data-timeline-row-id="row-2">
    <div data-testid="plan-review-request" class="overflow-hidden rounded-lg border border-border bg-card">
      <div class="overflow-auto px-3 py-2"><div data-markdown-preview class="text-xs">${SNIPPET}</div></div>
    </div>
  </div>
  <div data-timeline-row-id="row-3">
    <div class="w-full" data-message-column>
      <div class="group/message ml-auto flex w-fit max-w-[70%] flex-col items-end">
        <div class="flex w-fit max-w-full flex-col items-end">
          <div class="max-w-full rounded-xl border border-border-seam bg-surface-recessed px-4 py-2.5 text-sm"><div data-markdown-preview><p>Please check it.</p></div></div>
        </div>
      </div>
    </div>
  </div>
  <div data-timeline-row-id="row-4">
    <div class="min-w-0" data-message-column>
      <div data-markdown-preview><p>Here is the card.</p></div>
      <div class="rounded-xl border border-border bg-card">assistant card</div>
      <div class="flex flex-col items-end"><div class="rounded-xl">assistant aside</div></div>
    </div>
  </div>
  <aside id="file-panel"><div class="file-preview"><div data-markdown-preview>${SNIPPET}</div></div></aside>
  <div data-app-composer data-app-composer-role="primary" class="space-y-2">
    <div class="grid gap-2 grid-cols-[minmax(0,1fr)]">
      <section aria-label="Background commands" class="rounded-lg border border-border bg-surface-raised-solid overflow-hidden">
        <section role="region" class="grid overflow-hidden"></section>
      </section>
      <section aria-label="Approval needed" data-testid="approval-banner" class="mb-2 rounded-lg border border-border bg-surface-recessed"></section>
      <section aria-label="Child threads" class="rounded-lg border border-border">
        <section aria-label="Question" data-testid="user-question-banner" data-presentation="inline"></section>
      </section>
    </div>
    <div data-follow-up-composer-anchor>
      <div data-follow-up-composer><div data-composer-box><form data-promptbox class="rounded-xl border border-border bg-background shadow-lift"><div contenteditable="true" role="textbox"></div></form></div></div>
    </div>
  </div>`;

/** The banner stack: BB's grid above the prompt box. */
const STACK = "[data-app-composer] > div.grid";

/** Every part's mark, by attribute. */
const MARKS = [
  CHAT_CODE_ATTRIBUTE,
  CHAT_BANNERS_ATTRIBUTE,
  CHAT_PROMPT_ATTRIBUTE,
  CHAT_APPROVAL_ATTRIBUTE,
  CHAT_USER_ATTRIBUTE,
  CHAT_ACTIONS_ATTRIBUTE,
  CHAT_SELECTION_ATTRIBUTE,
];
const ALL_PARTS = "promptBar mergedBanners approvalCard userBubbles codeChips messageActions selectionPill workRows treeLines monoLabels toolChips loader shimmer unreadMarker";
/** BB's selection pill, which Radix renders in a portal at the end of the body. */
const SELECTION_PILL =
  '<div data-radix-popper-content-wrapper><div role="group" aria-label="Selection actions" data-touch-selection-passthrough class="rounded-md border bg-popover p-0.5 shadow-md"><div class="flex items-center"><button type="button">Add to chat</button></div></div></div>';

const settings = (patch: Partial<ChatSettings> = {}): ChatSettings => ({ ...DEFAULT_CHAT_SETTINGS, ...patch });
const marked = () => [...document.querySelectorAll(`[${CHAT_CODE_ATTRIBUTE}]`)].map((element) => element.textContent);
/** The elements carrying `attribute`, described by tag and BB's test id or label. */
const carrying = (attribute: string) =>
  [...document.querySelectorAll(`[${attribute}]`)].map(
    (element) => `${element.tagName.toLowerCase()} ${element.getAttribute("data-testid") ?? element.getAttribute("aria-label") ?? ""}`.trim(),
  );
const anyMark = () => MARKS.some((attribute) => document.querySelector(`[${attribute}]`) !== null);
const root = () => document.documentElement.getAttribute(CHAT_ROOT_ATTRIBUTE);
const style = () => document.querySelectorAll(`style[${CHAT_STYLE_ATTRIBUTE}]`).length;
/** Lets the observer's microtask run, then one animation frame pass. */
const nextFrame = async () => {
  await Promise.resolve();
  await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
};

function addMessage(text: string): HTMLElement {
  const row = document.createElement("div");
  row.setAttribute("data-timeline-row-id", text);
  row.innerHTML = `<div data-message-column><div data-markdown-preview><p><code>${text}</code></p></div></div>`;
  document.body.append(row);
  return row;
}

/** Markdown that is not a message: a file preview's or a plan card's. */
function addNonMessage(text: string, kind: "file" | "plan"): void {
  const host = document.createElement("div");
  host.innerHTML =
    kind === "file"
      ? `<div class="file-preview"><div data-markdown-preview><p><code>${text}</code></p></div></div>`
      : `<div data-timeline-row-id="${text}"><div data-testid="plan-review-request"><div data-markdown-preview><p><code>${text}</code></p></div></div></div>`;
  document.body.append(host);
}

let markers: ChatMarkers | null = null;
beforeEach(() => {
  document.body.innerHTML = MESSAGE;
});
afterEach(() => {
  markers?.dispose();
  markers = null;
  vi.restoreAllMocks();
  document.body.innerHTML = "";
});

describe("createChatMarkers", () => {
  it("marks inline code in message bodies only: not a code block, a file preview or a plan card with the same snippet", () => {
    const outside = document.createElement("code");
    outside.textContent = "elsewhere";
    document.body.append(outside);
    markers = createChatMarkers();
    markers.apply(settings());
    expect(marked()).toEqual(["npm test"]);
    expect(root()).toBe(ALL_PARTS);
    expect(style()).toBe(1);
  });

  it("marks the prompt box, the cards in the banner stack and the user's message, and nothing like them elsewhere", () => {
    // A form that is not BB's prompt box, and a user-style bubble outside a message column.
    document.body.insertAdjacentHTML(
      "beforeend",
      '<form data-promptbox-like></form><div class="ml-auto"><div class="items-end"><div class="rounded-xl">aside</div></div></div>',
    );
    markers = createChatMarkers();
    markers.apply(settings());
    expect(carrying(CHAT_PROMPT_ATTRIBUTE)).toEqual(["form"]);
    expect(carrying(CHAT_APPROVAL_ATTRIBUTE)).toEqual(["section approval-banner"]);
    // Only the user's bubble: not a rounded card in an assistant's message column.
    expect(carrying(CHAT_USER_ATTRIBUTE)).toEqual(["div"]);
    expect(document.querySelector(`[${CHAT_USER_ATTRIBUTE}]`)!.textContent).toBe("Please check it.");
    for (const card of document.querySelectorAll('[data-timeline-row-id="row-4"] .rounded-xl')) {
      expect(card.hasAttribute(CHAT_USER_ATTRIBUTE), card.textContent!).toBe(false);
    }
  });

  it("marks a message's action row, not one outside a message, and the selection pill when it opens and while it stays", async () => {
    document.body.insertAdjacentHTML("beforeend", '<div id="elsewhere"><div><button aria-label="Message actions"></button></div></div>');
    markers = createChatMarkers();
    markers.apply(settings());
    expect([...document.querySelectorAll(`[${CHAT_ACTIONS_ATTRIBUTE}]`)].map((element) => element.id)).toEqual(["actions-row"]);
    expect(carrying(CHAT_SELECTION_ATTRIBUTE)).toEqual([]);
    document.body.insertAdjacentHTML("beforeend", SELECTION_PILL);
    await nextFrame();
    expect(carrying(CHAT_SELECTION_ATTRIBUTE)).toEqual(["div Selection actions"]);
    // A reply that arrives later brings its own action row.
    const row = addMessage("later");
    row.querySelector("[data-message-column]")!.insertAdjacentHTML("beforeend", '<div><div id="later-row"><button aria-label="Message actions"></button></div></div>');
    await nextFrame();
    expect([...document.querySelectorAll(`[${CHAT_ACTIONS_ATTRIBUTE}]`)].map((element) => element.id)).toEqual(["actions-row", "later-row"]);
  });

  it("marks question and plan-review cards that arrive in the banner stack, and a prompt box that mounts later", async () => {
    markers = createChatMarkers();
    markers.apply(settings());
    const stack = document.querySelector(STACK)!;
    stack.insertAdjacentHTML(
      "beforeend",
      '<section aria-label="Question" data-testid="user-question-banner"></section><section aria-label="Plan review" data-testid="plan-review-banner"></section>',
    );
    document.querySelector("[data-composer-box]")!.innerHTML = '<form data-promptbox class="rounded-xl"></form>';
    await nextFrame();
    expect(carrying(CHAT_APPROVAL_ATTRIBUTE)).toEqual(["section approval-banner", "section user-question-banner", "section plan-review-banner"]);
    expect(carrying(CHAT_PROMPT_ATTRIBUTE)).toEqual(["form"]);
  });

  it("marks only message code among new content: not code arriving in a file preview or a plan card", async () => {
    markers = createChatMarkers();
    markers.apply(settings());
    addNonMessage("file", "file");
    addMessage("reply");
    addNonMessage("plan", "plan");
    document.querySelector("#file-panel [data-markdown-preview] p")!.insertAdjacentHTML("beforeend", " <code>more</code>");
    document.querySelector('[data-testid="plan-review-request"] p')!.insertAdjacentHTML("beforeend", " <code>more</code>");
    await nextFrame();
    expect(marked()).toEqual(["npm test", "reply"]);
  });

  it("marks code that arrives later on the next frame, in one pass for many mutations", async () => {
    markers = createChatMarkers();
    markers.apply(settings());
    const frames = vi.spyOn(window, "requestAnimationFrame");
    addMessage("one");
    addMessage("two");
    await Promise.resolve();
    addMessage("three");
    expect(marked()).toEqual(["npm test"]);
    await nextFrame();
    expect(marked()).toEqual(["npm test", "one", "two", "three"]);
    // The test's own frame request is the other one.
    expect(frames.mock.calls.length).toBe(2);
  });

  it("marks code inserted into an existing message", async () => {
    markers = createChatMarkers();
    markers.apply(settings());
    const paragraph = document.querySelector("[data-markdown-preview] p")!;
    paragraph.insertAdjacentHTML("beforeend", " and <code>tsc</code>");
    await nextFrame();
    expect(marked()).toEqual(["npm test", "tsc"]);
  });

  it("removes a part's marks and token when the part is turned off, and marks again when it is back", async () => {
    markers = createChatMarkers();
    markers.apply(settings());
    markers.apply(settings({ codeChips: false }));
    expect(marked()).toEqual([]);
    expect(root()).toBe("promptBar mergedBanners approvalCard userBubbles messageActions selectionPill workRows treeLines monoLabels toolChips loader shimmer unreadMarker");
    addMessage("later");
    await nextFrame();
    expect(marked()).toEqual([]);
    markers.apply(settings());
    expect(marked()).toEqual(["npm test", "later"]);
    expect(root()).toBe(ALL_PARTS);
  });

  for (const [name, off] of [
    ["turning the feature off", (m: ChatMarkers) => m.apply(settings({ enabled: false }))],
    ["disposing", (m: ChatMarkers) => m.dispose()],
  ] as const) {
    it(`${name} removes every mark, the root attribute, the style, the observer and a pending frame`, async () => {
      const disconnect = vi.spyOn(MutationObserver.prototype, "disconnect");
      const cancel = vi.spyOn(window, "cancelAnimationFrame");
      markers = createChatMarkers();
      markers.apply(settings());
      addMessage("pending");
      await Promise.resolve();
      off(markers);
      expect(anyMark()).toBe(false);
      expect(document.documentElement.hasAttribute(CHAT_ROOT_ATTRIBUTE)).toBe(false);
      expect(style()).toBe(0);
      expect(disconnect).toHaveBeenCalled();
      expect(cancel).toHaveBeenCalled();
      addMessage("after");
      await nextFrame();
      expect(marked()).toEqual([]);
    });
  }

  it("does nothing after dispose, and keeps one observer across many applies", () => {
    const observe = vi.spyOn(MutationObserver.prototype, "observe");
    const disconnect = vi.spyOn(MutationObserver.prototype, "disconnect");
    markers = createChatMarkers();
    for (let index = 0; index < 5; index += 1) markers.apply(settings());
    markers.apply(settings({ enabled: false }));
    markers.apply(settings());
    expect(observe.mock.calls.length - disconnect.mock.calls.length).toBe(1);
    markers.dispose();
    markers.apply(settings());
    expect(anyMark()).toBe(false);
    expect(document.documentElement.hasAttribute(CHAT_ROOT_ATTRIBUTE)).toBe(false);
    expect(observe.mock.calls.length - disconnect.mock.calls.length).toBe(0);
  });

  it("marks the banner stack while it holds a banner, and unmarks it on the frame after the last one goes", async () => {
    markers = createChatMarkers();
    markers.apply(settings());
    const stack = document.querySelector(STACK)!;
    expect(stack.hasAttribute(CHAT_BANNERS_ATTRIBUTE)).toBe(true);
    expect(document.querySelectorAll(`[${CHAT_BANNERS_ATTRIBUTE}]`)).toHaveLength(1);
    for (const banner of stack.querySelectorAll(":scope > section")) banner.remove();
    await nextFrame();
    expect(stack.hasAttribute(CHAT_BANNERS_ATTRIBUTE)).toBe(false);
    stack.insertAdjacentHTML("beforeend", '<section aria-label="Question"></section>');
    expect(stack.hasAttribute(CHAT_BANNERS_ATTRIBUTE)).toBe(false);
    await nextFrame();
    expect(stack.hasAttribute(CHAT_BANNERS_ATTRIBUTE)).toBe(true);
  });

  it("does not mark an empty banner stack, nor one that arrives empty", async () => {
    for (const banner of document.querySelectorAll(`${STACK} > section`)) banner.remove();
    markers = createChatMarkers();
    markers.apply(settings());
    expect(document.querySelector(`[${CHAT_BANNERS_ATTRIBUTE}]`)).toBeNull();
    const composer = document.createElement("div");
    composer.setAttribute("data-app-composer", "");
    composer.innerHTML = '<div class="grid"></div>';
    document.body.append(composer);
    await nextFrame();
    expect(document.querySelector(`[${CHAT_BANNERS_ATTRIBUTE}]`)).toBeNull();
  });

  it("keeps each part's marks to its own switch", () => {
    markers = createChatMarkers();
    document.body.insertAdjacentHTML("beforeend", SELECTION_PILL);
    const parts = {
      promptBar: CHAT_PROMPT_ATTRIBUTE,
      mergedBanners: CHAT_BANNERS_ATTRIBUTE,
      approvalCard: CHAT_APPROVAL_ATTRIBUTE,
      userBubbles: CHAT_USER_ATTRIBUTE,
      codeChips: CHAT_CODE_ATTRIBUTE,
      messageActions: CHAT_ACTIONS_ATTRIBUTE,
      selectionPill: CHAT_SELECTION_ATTRIBUTE,
    };
    for (const [part, attribute] of Object.entries(parts)) {
      markers.apply(settings({ ...CHAT_PART_OFF, [part]: true }));
      expect(root(), part).toBe(part);
      for (const other of MARKS) {
        expect(document.querySelector(`[${other}]`) !== null, `${part}: ${other}`).toBe(other === attribute);
      }
    }
  });

  /**
   * Master × parts combinations, from a page the controller has already
   * restyled. A part is on at its default and off at its value that shows
   * nothing. Every subset of the parts that mark BB elements, with the
   * work-row parts off (on and off); and, with the restyle on, the work-row
   * parts all on or one at a time, each against no marking part, every one,
   * and each alone. The work-row parts share the work marks, so one of them
   * against the subsets stands for the rest.
   */
  const WORK_ROW_PARTS: ChatPart[] = ["workRows", "treeLines", "monoLabels", "toolChips", "loader", "shimmer", "unreadMarker"];
  const MARKING_PARTS = CHAT_PARTS.filter((part) => !WORK_ROW_PARTS.includes(part));
  const pick = (enabled: boolean, on: readonly ChatPart[]) =>
    ({ enabled, ...Object.fromEntries(CHAT_PARTS.map((part) => [part, on.includes(part) ? DEFAULT_CHAT_SETTINGS[part] : CHAT_PART_OFF[part]])) }) as ChatSettings;
  const subsets = Array.from({ length: 2 ** MARKING_PARTS.length }, (_, mask) => MARKING_PARTS.filter((_, index) => (mask & (1 << index)) !== 0));
  const fewSubsets = [[], MARKING_PARTS, ...MARKING_PARTS.map((part) => [part])];
  const combinations = [
    ...[true, false].flatMap((enabled) => subsets.map((on) => pick(enabled, on))),
    ...[WORK_ROW_PARTS, ...WORK_ROW_PARTS.map((part) => [part])].flatMap((work) => fewSubsets.map((on) => pick(true, [...on, ...work]))),
    pick(false, CHAT_PARTS),
  ];
  /** Every element carrying a chat attribute, the root included. */
  const owned = () =>
    [document.documentElement, ...document.querySelectorAll("*")].filter((element) =>
      element.getAttributeNames().some((name) => name.startsWith("data-gnx-chat")),
    ).length;

  for (const combination of combinations) {
    const on = combination.enabled ? CHAT_PARTS.filter((part) => combination[part] !== CHAT_PART_OFF[part]) : [];
    const name = `${combination.enabled ? "on" : "off"}, ${on.length === 0 ? "nothing showing" : on.join(" ")}`;
    it(`owns ${on.length === 0 ? "nothing" : "only what shows"} with the restyle ${name}`, () => {
      const observe = vi.spyOn(MutationObserver.prototype, "observe");
      const disconnect = vi.spyOn(MutationObserver.prototype, "disconnect");
      markers = createChatMarkers();
      markers.apply(settings());
      markers.apply(combination);
      const observers = observe.mock.calls.length - disconnect.mock.calls.length;
      if (on.length === 0) {
        expect(document.documentElement.hasAttribute(CHAT_ROOT_ATTRIBUTE)).toBe(false);
        expect(owned()).toBe(0);
        expect(style()).toBe(0);
        expect(observers).toBe(0);
      } else {
        expect(root()).toBe(on.join(" "));
        expect(style()).toBe(1);
        expect(observers).toBe(1);
      }
      // A choice part's value is on the root exactly while that part shows.
      const variant = document.documentElement.getAttribute(chatVariantAttribute("toolChips"));
      expect(variant).toBe(on.includes("toolChips") ? combination.toolChips : null);
    });
  }

  it("puts the root attribute, style and observer back when a part comes back on after every part was off", () => {
    const observe = vi.spyOn(MutationObserver.prototype, "observe");
    const disconnect = vi.spyOn(MutationObserver.prototype, "disconnect");
    markers = createChatMarkers();
    const none = CHAT_PART_OFF;
    markers.apply(settings(none));
    expect(document.documentElement.hasAttribute(CHAT_ROOT_ATTRIBUTE)).toBe(false);
    for (const part of CHAT_PARTS) {
      markers.apply(settings({ ...none, [part]: DEFAULT_CHAT_SETTINGS[part] }));
      expect(root(), part).toBe(part);
      expect(style(), part).toBe(1);
      expect(observe.mock.calls.length - disconnect.mock.calls.length, part).toBe(1);
      markers.apply(settings(none));
      expect(owned(), part).toBe(0);
      expect(style(), part).toBe(0);
      expect(observe.mock.calls.length - disconnect.mock.calls.length, part).toBe(0);
    }
  });

  it("ignores a snapshot that does not match the schema", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    markers = createChatMarkers();
    markers.apply({ enabled: "yes" } as never);
    expect(document.documentElement.hasAttribute(CHAT_ROOT_ATTRIBUTE)).toBe(false);
    expect(warn).toHaveBeenCalledTimes(1);
  });
});
