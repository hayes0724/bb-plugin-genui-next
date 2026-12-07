// @vitest-environment jsdom
// The font overlay controller on a page with BB's token sheet: the element it
// owns, that BB's stack is read without our own value in it, which page
// changes cause a read (one per frame) and which never do, and that turning
// it off or disposing leaves nothing behind.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { RoleResolution } from "./model";
import { FONTS_ATTRIBUTE, createFontOverlay, type FontOverlay, type FontOverlayState } from "./overlay";

const BB: RoleResolution = { kind: "bb" };
const system = (family: string): RoleResolution => ({ kind: "system", family, declared: false });
const library: RoleResolution = {
  kind: "library",
  family: "JetBrains Mono",
  alias: "gnx-font-0123456789abcdef",
  faces: [{ content: `sha256:${"a".repeat(64)}`, url: "/fonts/a", weight: "100 800", style: "normal", format: "woff2" }],
};
const state = (roles: Partial<FontOverlayState["roles"]>, enabled = true): FontOverlayState => ({
  enabled,
  roles: { sans: BB, mono: BB, terminal: BB, ...roles },
});

let overlays: FontOverlay[] = [];
let palette: HTMLStyleElement;

beforeEach(() => {
  palette = document.createElement("style");
  palette.textContent = ":root { --font-sans: Inter, sans-serif; --font-mono: ui-monospace, monospace; --font-terminal: Menlo, monospace; }";
  document.head.appendChild(palette);
});

afterEach(() => {
  overlays.forEach((overlay) => overlay.dispose());
  overlays = [];
  document.head.innerHTML = "";
  document.documentElement.getAttributeNames().forEach((name) => document.documentElement.removeAttribute(name));
  vi.restoreAllMocks();
});

const create = () => {
  const overlay = createFontOverlay();
  overlays.push(overlay);
  return overlay;
};
/** A token as the page computes it, without the spaces jsdom drops after commas. */
const token = (name: string) => getComputedStyle(document.documentElement).getPropertyValue(name).replace(/,\s*/g, ",").trim();
const ownElements = () => document.head.querySelectorAll(`[${FONTS_ATTRIBUTE}]`);
/** Lets the observer's microtask run, then one animation frame. */
const nextFrame = async () => {
  await Promise.resolve();
  await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
};
/** Counts stack reads: every getComputedStyle of <html>. */
const countReads = () => {
  const original = window.getComputedStyle.bind(window);
  const reads = { count: 0 };
  vi.spyOn(window, "getComputedStyle").mockImplementation((element, pseudo) => {
    if (element === document.documentElement) reads.count += 1;
    return original(element, pseudo);
  });
  return reads;
};
const setPalette = (mono: string) => {
  palette.textContent = `:root { --font-sans: Inter, sans-serif; --font-mono: ${mono}; --font-terminal: Menlo, monospace; }`;
};

describe("the font overlay", () => {
  it("adds two elements, the faces and the token rule, that set a library role's token before BB's stack, with its faces, and leaves BB's roles alone", () => {
    create().apply(state({ mono: library }));
    expect([...ownElements()].map((element) => element.getAttribute(FONTS_ATTRIBUTE))).toEqual(["faces", "tokens"]);
    expect(ownElements()[0]!.textContent).toContain('@font-face { font-family: "gnx-font-0123456789abcdef"');
    expect(token("--font-mono")).toBe('"gnx-font-0123456789abcdef",ui-monospace,monospace');
    expect(token("--font-sans")).toBe("Inter,sans-serif");
  });

  it("wins over a palette's more specific rule, whatever the order of the sheets", () => {
    create().apply(state({ mono: system("Menlo") }));
    const dark = document.createElement("style");
    dark.textContent = ":root.dark { --font-mono: Courier, monospace; }";
    document.head.appendChild(dark);
    document.documentElement.className = "dark";
    expect(token("--font-mono").startsWith('"Menlo"')).toBe(true);
  });

  it("re-reads BB's stack after a palette change, without our own system family in it", async () => {
    create().apply(state({ mono: system("Menlo") }));
    expect(token("--font-mono")).toBe('"Menlo",ui-monospace,monospace');
    setPalette("Courier, monospace");
    await nextFrame();
    expect(token("--font-mono")).toBe('"Menlo",Courier,monospace');
    setPalette("SF Mono, monospace");
    await nextFrame();
    expect(token("--font-mono")).toBe('"Menlo",SF Mono,monospace');
  });

  it("re-reads BB's stack without our own alias in it", async () => {
    create().apply(state({ mono: library }));
    setPalette("Courier, monospace");
    await nextFrame();
    expect(token("--font-mono")).toBe('"gnx-font-0123456789abcdef",Courier,monospace');
  });

  it("leaves its elements untouched when applied the state they already show", async () => {
    const overlay = create();
    overlay.apply(state({ sans: system("Georgia"), mono: library }));
    const records: MutationRecord[] = [];
    const observer = new MutationObserver((batch) => records.push(...batch));
    ownElements().forEach((element) => observer.observe(element, { childList: true, characterData: true, subtree: true }));
    overlay.apply(state({ sans: system("Georgia"), mono: library }));
    await Promise.resolve();
    records.push(...observer.takeRecords());
    observer.disconnect();
    expect(records).toEqual([]);
  });

  it("does not read again for its own writes", async () => {
    const overlay = create();
    overlay.apply(state({ mono: system("Menlo") }));
    const reads = countReads();
    overlay.apply(state({ mono: system("Georgia") }));
    overlay.apply(state({ mono: library }));
    await nextFrame();
    expect(reads.count).toBe(0);
  });

  it("reads once per frame for a burst of palette changes", async () => {
    create().apply(state({ mono: library }));
    const reads = countReads();
    for (const mono of ["A, monospace", "B, monospace", "C, monospace"]) setPalette(mono);
    document.documentElement.className = "dark";
    await nextFrame();
    expect(reads.count).toBe(1);
    expect(token("--font-mono")).toBe('"gnx-font-0123456789abcdef",C,monospace');
  });

  it.each([
    ["a data-gnx attribute on <html>", () => document.documentElement.setAttribute("data-gnx-chat", "promptBar")],
    [
      "another feature's style",
      () => {
        const other = document.createElement("style");
        other.setAttribute("data-gnx-chat", "");
        other.textContent = ":root { --font-mono: Nope; }";
        document.head.appendChild(other);
      },
    ],
    [
      "a style without font tokens",
      () => {
        const other = document.createElement("style");
        other.textContent = ".x { color: red; }";
        document.head.appendChild(other);
      },
    ],
    [
      "a script or a meta tag",
      () => {
        document.head.appendChild(document.createElement("meta"));
      },
    ],
  ])("does not read for %s", async (_label, change) => {
    create().apply(state({ mono: library }));
    const reads = countReads();
    change();
    await nextFrame();
    expect(reads.count).toBe(0);
  });

  it.each([
    ["a class change on <html>", () => document.documentElement.classList.add("light")],
    [
      "a stylesheet link",
      () => {
        const link = document.createElement("link");
        link.rel = "stylesheet";
        link.href = "data:text/css,";
        document.head.appendChild(link);
      },
    ],
    ["a palette style's text", () => setPalette("Courier, monospace")],
    [
      "a palette style removed",
      () => {
        palette.remove();
      },
    ],
  ])("reads again for %s", async (_label, change) => {
    create().apply(state({ mono: library }));
    const reads = countReads();
    change();
    await nextFrame();
    expect(reads.count).toBe(1);
  });

  it("reads again when the system colour scheme changes", async () => {
    const listeners: Array<() => void> = [];
    Object.defineProperty(window, "matchMedia", {
      configurable: true,
      value: () => ({ addEventListener: (_: string, fn: () => void) => listeners.push(fn), removeEventListener: () => {} }),
    });
    try {
      create().apply(state({ mono: library }));
      const reads = countReads();
      listeners.forEach((fn) => fn());
      await nextFrame();
      expect(reads.count).toBe(1);
    } finally {
      delete (window as { matchMedia?: unknown }).matchMedia;
    }
  });

  it("reads nothing while every role is BB's, and nothing is in the page", async () => {
    create().apply(state({}));
    const reads = countReads();
    setPalette("Courier, monospace");
    await nextFrame();
    expect([reads.count, ownElements().length]).toEqual([0, 0]);
  });

  it("removes its element when turned off, and puts it back when turned on", () => {
    const overlay = create();
    overlay.apply(state({ mono: library }));
    overlay.apply(state({ mono: library }, false));
    expect(ownElements()).toHaveLength(0);
    expect(token("--font-mono")).toBe("ui-monospace,monospace");
    overlay.apply(state({ mono: library }));
    expect(ownElements()).toHaveLength(2);
  });

  it("leaves no element, observer or frame behind when disposed", async () => {
    const overlay = create();
    overlay.apply(state({ mono: library }));
    setPalette("Courier, monospace");
    // The observer's callback runs as a microtask and requests the frame.
    await Promise.resolve();
    const cancel = vi.spyOn(window, "cancelAnimationFrame");
    overlay.dispose();
    expect(cancel).toHaveBeenCalled();
    expect(ownElements()).toHaveLength(0);
    const reads = countReads();
    setPalette("SF Mono, monospace");
    await nextFrame();
    expect(reads.count).toBe(0);
    overlay.apply(state({ mono: library }));
    expect(ownElements()).toHaveLength(0);
  });
});
