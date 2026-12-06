// @vitest-environment jsdom
// The chat marker controller on BB's markup: which elements it marks, that it
// batches mutations into one pass per frame, and that turning a part or the
// feature off, or disposing, leaves no mark, style, observer or frame behind.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CHAT_BANNERS_ATTRIBUTE, CHAT_CODE_ATTRIBUTE, CHAT_ROOT_ATTRIBUTE, CHAT_STYLE_ATTRIBUTE, createChatMarkers, type ChatMarkers } from "./markers";
import { CHAT_PARTS, DEFAULT_CHAT_SETTINGS, type ChatSettings } from "./model";

/**
 * The same snippet three ways, as BB 0.51 renders each: a message body in a
 * timeline row's message column (with a code block), a Markdown file preview
 * in the side panel, and a plan-review card (in a timeline row, outside any
 * message column). Only the message is chat.
 */
const SNIPPET = '<p>Run <code class="rounded bg-muted/70 px-1.5 py-0.5 font-mono text-xs">npm test</code> first.</p>';
const MESSAGE = `
  <div data-timeline-row-id="row-1">
    <div data-message-column>
      <div data-markdown-preview>
        ${SNIPPET}
        <pre class="bb-code-highlight"><code class="font-mono text-xs language-ts">const a = 1;</code></pre>
      </div>
    </div>
  </div>
  <div data-timeline-row-id="row-2">
    <div data-testid="plan-review-request" class="overflow-hidden rounded-lg border border-border bg-card">
      <div class="overflow-auto px-3 py-2"><div data-markdown-preview class="text-xs">${SNIPPET}</div></div>
    </div>
  </div>
  <aside id="file-panel"><div class="file-preview"><div data-markdown-preview>${SNIPPET}</div></div></aside>
  <div data-app-composer data-app-composer-role="primary" class="space-y-2">
    <div class="grid gap-2 grid-cols-[minmax(0,1fr)]">
      <section aria-label="Background commands" class="rounded-lg border border-border bg-surface-raised-solid overflow-hidden">
        <section role="region" class="grid overflow-hidden"></section>
      </section>
    </div>
    <div data-follow-up-composer-anchor></div>
  </div>`;

/** The banner stack: BB's grid above the prompt box. */
const STACK = "[data-app-composer] > div.grid";

const settings = (patch: Partial<ChatSettings> = {}): ChatSettings => ({ ...DEFAULT_CHAT_SETTINGS, ...patch });
const marked = () => [...document.querySelectorAll(`[${CHAT_CODE_ATTRIBUTE}]`)].map((element) => element.textContent);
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
    expect(root()).toBe("codeChips mergedBanners");
    expect(style()).toBe(1);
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
    expect(root()).toBe("mergedBanners");
    addMessage("later");
    await nextFrame();
    expect(marked()).toEqual([]);
    markers.apply(settings());
    expect(marked()).toEqual(["npm test", "later"]);
    expect(root()).toBe("codeChips mergedBanners");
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
      expect(marked()).toEqual([]);
      expect(document.querySelector(`[${CHAT_BANNERS_ATTRIBUTE}]`)).toBeNull();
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
    expect(marked()).toEqual([]);
    expect(document.documentElement.hasAttribute(CHAT_ROOT_ATTRIBUTE)).toBe(false);
    expect(observe.mock.calls.length - disconnect.mock.calls.length).toBe(0);
  });

  it("marks the banner stack while it holds a banner, and unmarks it on the frame after the last one goes", async () => {
    markers = createChatMarkers();
    markers.apply(settings());
    const stack = document.querySelector(STACK)!;
    expect(stack.hasAttribute(CHAT_BANNERS_ATTRIBUTE)).toBe(true);
    expect(document.querySelectorAll(`[${CHAT_BANNERS_ATTRIBUTE}]`)).toHaveLength(1);
    stack.querySelector("section")!.remove();
    await nextFrame();
    expect(stack.hasAttribute(CHAT_BANNERS_ATTRIBUTE)).toBe(false);
    stack.insertAdjacentHTML("beforeend", '<section aria-label="Question"></section>');
    expect(stack.hasAttribute(CHAT_BANNERS_ATTRIBUTE)).toBe(false);
    await nextFrame();
    expect(stack.hasAttribute(CHAT_BANNERS_ATTRIBUTE)).toBe(true);
  });

  it("does not mark an empty banner stack, nor one that arrives empty", async () => {
    document.querySelector(`${STACK} > section`)!.remove();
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
    markers.apply(settings({ mergedBanners: false }));
    expect(marked()).toEqual(["npm test"]);
    expect(document.querySelector(`[${CHAT_BANNERS_ATTRIBUTE}]`)).toBeNull();
    expect(root()).toBe("codeChips");
    markers.apply(settings({ codeChips: false }));
    expect(marked()).toEqual([]);
    expect(document.querySelectorAll(`[${CHAT_BANNERS_ATTRIBUTE}]`)).toHaveLength(1);
    expect(root()).toBe("mergedBanners");
  });

  /** Every master × parts combination, from a page the controller has already restyled. */
  const combinations = [true, false].flatMap((enabled) =>
    Array.from({ length: 2 ** CHAT_PARTS.length }, (_, mask) => {
      const parts = Object.fromEntries(CHAT_PARTS.map((part, index) => [part, (mask & (1 << index)) !== 0]));
      return { enabled, ...parts } as ChatSettings;
    }),
  );
  /** Every element carrying a chat attribute, the root included. */
  const owned = () =>
    [document.documentElement, ...document.querySelectorAll("*")].filter((element) =>
      element.getAttributeNames().some((name) => name.startsWith("data-gnx-chat")),
    ).length;

  for (const combination of combinations) {
    const on = combination.enabled ? CHAT_PARTS.filter((part) => combination[part]) : [];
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
    });
  }

  it("puts the root attribute, style and observer back when a part comes back on after every part was off", () => {
    const observe = vi.spyOn(MutationObserver.prototype, "observe");
    const disconnect = vi.spyOn(MutationObserver.prototype, "disconnect");
    markers = createChatMarkers();
    const none = Object.fromEntries(CHAT_PARTS.map((part) => [part, false]));
    markers.apply(settings(none));
    expect(document.documentElement.hasAttribute(CHAT_ROOT_ATTRIBUTE)).toBe(false);
    for (const part of CHAT_PARTS) {
      markers.apply(settings({ ...none, [part]: true }));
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
