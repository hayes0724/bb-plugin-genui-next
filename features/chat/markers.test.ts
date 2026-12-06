// @vitest-environment jsdom
// The chat marker controller on BB's markup: which elements it marks, that it
// batches mutations into one pass per frame, and that turning a part or the
// feature off, or disposing, leaves no mark, style, observer or frame behind.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CHAT_CODE_ATTRIBUTE, CHAT_ROOT_ATTRIBUTE, CHAT_STYLE_ATTRIBUTE, createChatMarkers, type ChatMarkers } from "./markers";
import { DEFAULT_CHAT_SETTINGS, type ChatSettings } from "./model";

/** A message as BB 0.51 renders it: inline code in a paragraph, a code block in a pre. */
const MESSAGE = `
  <div data-timeline-row-id="row-1">
    <div data-message-column>
      <div data-markdown-preview>
        <p>Run <code class="rounded bg-muted/70 px-1.5 py-0.5 font-mono text-xs">npm test</code> first.</p>
        <pre class="bb-code-highlight"><code class="font-mono text-xs language-ts">const a = 1;</code></pre>
      </div>
    </div>
  </div>`;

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
  row.innerHTML = `<div data-markdown-preview><p><code>${text}</code></p></div>`;
  document.body.append(row);
  return row;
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
  it("marks inline code in messages, not code blocks or code outside a message, and sets the root and its style", () => {
    const outside = document.createElement("code");
    outside.textContent = "elsewhere";
    document.body.append(outside);
    markers = createChatMarkers();
    markers.apply(settings());
    expect(marked()).toEqual(["npm test"]);
    expect(root()).toBe("codeChips");
    expect(style()).toBe(1);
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
    expect(root()).toBe("");
    addMessage("later");
    await nextFrame();
    expect(marked()).toEqual([]);
    markers.apply(settings());
    expect(marked()).toEqual(["npm test", "later"]);
    expect(root()).toBe("codeChips");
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

  it("starts no observer while the feature is on with every part off", () => {
    const observe = vi.spyOn(MutationObserver.prototype, "observe");
    markers = createChatMarkers();
    markers.apply(settings({ codeChips: false }));
    expect(observe).not.toHaveBeenCalled();
    expect(root()).toBe("");
  });

  it("ignores a snapshot that does not match the schema", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    markers = createChatMarkers();
    markers.apply({ enabled: "yes" } as never);
    expect(document.documentElement.hasAttribute(CHAT_ROOT_ATTRIBUTE)).toBe(false);
    expect(warn).toHaveBeenCalledTimes(1);
  });
});
