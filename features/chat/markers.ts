// The framework-free DOM controller for the chat parts. No React and no SDK
// imports, so it runs in jsdom tests.
//
// While a part shows, it owns three things in the page: the root attribute
// that gates every chat rule (`data-gnx-chat`, holding the tokens of the parts
// that show), the chat stylesheet, and the markers it sets on BB elements a
// rule cannot select by itself. With nothing showing it owns none of them.
// BB's markup is matched here and nowhere else, so a BB upgrade that
// renames a hook is a change to one CHAT_MARKERS row.
//
// Hot-path rules: one MutationObserver, and only while a part that needs
// markers shows. Its callback only queues the added elements, and the parent
// of a child change when that parent is a kind marked by its children (a
// banner stack gaining its first banner or losing its last); one animation frame checks everything queued since the
// last one, so streaming text costs one pass per frame at most. No :has().
import { activeParts, chatSettings, type ChatPart, type ChatSettings } from "./model";
import { CHAT_CSS } from "./styles";

export const CHAT_ROOT_ATTRIBUTE = "data-gnx-chat";
export const CHAT_STYLE_ATTRIBUTE = "data-gnx-chat-style";
export const CHAT_CODE_ATTRIBUTE = "data-gnx-chat-code";
export const CHAT_BANNERS_ATTRIBUTE = "data-gnx-chat-banners";

export interface ChatMarker {
  part: ChatPart;
  /** The attribute set on each matching element; the part's CSS keys on it. */
  attribute: string;
  /** The BB elements to mark. */
  selector: string;
  /** Matching elements inside one of these are left unmarked. */
  exclude?: string;
  /**
   * When set, a matching element is marked only while it has a child matching
   * this, and is re-checked whenever its children change (no :has()).
   */
  withChild?: string;
}

/**
 * One row per marker, as BB 0.51 renders each element:
 * - a message body (a user's or an assistant's, streaming or not) is a
 *   markdown preview inside the row's message column; inline code is a <code>
 *   there, and a code block a <code> inside a <pre>. The same markdown
 *   renderer also draws file previews and plan-review cards, outside any
 *   message column, and those stay BB's;
 * - the banners above the prompt box (child threads, background commands,
 *   approvals, questions) are each a <section aria-label> in one grid, which
 *   BB renders even when it holds none.
 */
export const CHAT_MARKERS: readonly ChatMarker[] = [
  {
    part: "codeChips",
    attribute: CHAT_CODE_ATTRIBUTE,
    selector: "[data-message-column] [data-markdown-preview] code",
    exclude: "pre",
  },
  {
    part: "mergedBanners",
    attribute: CHAT_BANNERS_ATTRIBUTE,
    selector: "[data-app-composer] > div.grid",
    withChild: ":scope > section[aria-label]",
  },
];

export interface ChatMarkers {
  /** Feeds the settings: updates the root tokens, the style, the observer and the marks. */
  apply(settings: ChatSettings): void;
  /** Removes every mark, the root attribute, the style, the observer and a pending frame. */
  dispose(): void;
}

const isElement = (node: Node): node is Element => node.nodeType === 1;

/** Sets or clears the marker on an element that matches its selector. */
function check(marker: ChatMarker, element: Element): void {
  const wanted =
    (marker.exclude === undefined || element.closest(marker.exclude) === null) &&
    (marker.withChild === undefined || element.querySelector(marker.withChild) !== null);
  if (wanted) element.setAttribute(marker.attribute, "");
  else element.removeAttribute(marker.attribute);
}

function markWithin(marker: ChatMarker, scope: Element): void {
  if (scope.matches(marker.selector)) check(marker, scope);
  for (const element of scope.querySelectorAll(marker.selector)) check(marker, element);
}

function unmark(marker: ChatMarker): void {
  for (const element of document.querySelectorAll(`[${marker.attribute}]`)) element.removeAttribute(marker.attribute);
}

export function createChatMarkers(): ChatMarkers {
  let disposed = false;
  let warnedInvalid = false;
  /** The markers whose part shows. */
  let live: ChatMarker[] = [];
  let style: HTMLStyleElement | null = null;
  let observer: MutationObserver | null = null;
  let frame: number | null = null;
  const queued = new Set<Element>();

  function flush(): void {
    frame = null;
    const scopes = [...queued].filter((element) => element.isConnected);
    queued.clear();
    for (const marker of live) for (const scope of scopes) markWithin(marker, scope);
  }

  function startObserver(): void {
    if (observer !== null) return;
    observer = new MutationObserver((records) => {
      for (const record of records) {
        for (const node of record.addedNodes) if (isElement(node)) queued.add(node);
        const target = record.target as Element;
        if (live.some((marker) => marker.withChild !== undefined && target.matches(marker.selector))) {
          queued.add(target);
        }
      }
      if (queued.size > 0 && frame === null) frame = requestAnimationFrame(flush);
    });
    observer.observe(document.body ?? document.documentElement, { childList: true, subtree: true });
  }

  function stopObserver(): void {
    observer?.disconnect();
    observer = null;
    if (frame !== null) cancelAnimationFrame(frame);
    frame = null;
    queued.clear();
  }

  function clear(): void {
    stopObserver();
    for (const marker of CHAT_MARKERS) unmark(marker);
    live = [];
    document.documentElement.removeAttribute(CHAT_ROOT_ATTRIBUTE);
    style?.remove();
    style = null;
  }

  function apply(input: ChatSettings): void {
    if (disposed) return;
    const parsed = chatSettings.schema.safeParse(input);
    if (!parsed.success) {
      if (!warnedInvalid) {
        warnedInvalid = true;
        console.warn("[genui-next] Ignored chat settings that did not match their schema.");
      }
      return;
    }
    // Nothing showing, whether the feature is off or every part is: own nothing.
    const parts = activeParts(parsed.data);
    if (parts.length === 0) {
      clear();
      return;
    }
    document.documentElement.setAttribute(CHAT_ROOT_ATTRIBUTE, parts.join(" "));
    if (style === null) {
      style = document.createElement("style");
      style.setAttribute(CHAT_STYLE_ATTRIBUTE, "");
      style.textContent = CHAT_CSS;
      document.head.append(style);
    }
    const next = CHAT_MARKERS.filter((marker) => parts.includes(marker.part));
    for (const marker of live) if (!next.includes(marker)) unmark(marker);
    for (const marker of next) if (!live.includes(marker)) markWithin(marker, document.body ?? document.documentElement);
    live = next;
    if (live.length > 0) startObserver();
    else stopObserver();
  }

  function dispose(): void {
    if (disposed) return;
    disposed = true;
    clear();
  }

  return { apply, dispose };
}
