// The framework-free DOM controller for the chat parts. No React and no SDK
// imports, so it runs in jsdom tests.
//
// It owns three things in the page: the root attribute that gates every chat
// rule (`data-gnx-chat`, holding the tokens of the parts that show), the chat
// stylesheet, and the markers it sets on BB elements a rule cannot select by
// itself. BB's markup is matched here and nowhere else, so a BB upgrade that
// renames a hook is a change to one CHAT_MARKERS row.
//
// Hot-path rules: one MutationObserver, and only while a part that needs
// markers shows. Its callback only queues the added elements; one animation
// frame marks everything queued since the last one, so streaming text costs
// one pass per frame at most. No :has() on timeline rows.
import { activeParts, chatSettings, type ChatPart, type ChatSettings } from "./model";
import { CHAT_CSS } from "./styles";

export const CHAT_ROOT_ATTRIBUTE = "data-gnx-chat";
export const CHAT_STYLE_ATTRIBUTE = "data-gnx-chat-style";
export const CHAT_CODE_ATTRIBUTE = "data-gnx-chat-code";

export interface ChatMarker {
  part: ChatPart;
  /** The attribute set on each matching element; the part's CSS keys on it. */
  attribute: string;
  /** The BB elements to mark. */
  selector: string;
  /** Matching elements inside one of these are left unmarked. */
  exclude?: string;
}

/**
 * One row per marker. BB 0.51 renders a message body (a user's or an
 * assistant's, streaming or not) as a markdown preview inside the row's
 * message column; inline code is a <code> there, and a code block a <code>
 * inside a <pre>. The same markdown renderer also draws file previews and
 * plan-review cards, outside any message column, and those stay BB's.
 */
export const CHAT_MARKERS: readonly ChatMarker[] = [
  {
    part: "codeChips",
    attribute: CHAT_CODE_ATTRIBUTE,
    selector: "[data-message-column] [data-markdown-preview] code",
    exclude: "pre",
  },
];

export interface ChatMarkers {
  /** Feeds the settings: updates the root tokens, the style, the observer and the marks. */
  apply(settings: ChatSettings): void;
  /** Removes every mark, the root attribute, the style, the observer and a pending frame. */
  dispose(): void;
}

const isElement = (node: Node): node is Element => node.nodeType === 1;

function matches(marker: ChatMarker, element: Element): boolean {
  return element.matches(marker.selector) && (marker.exclude === undefined || element.closest(marker.exclude) === null);
}

function markWithin(marker: ChatMarker, scope: Element): void {
  if (matches(marker, scope)) scope.setAttribute(marker.attribute, "");
  for (const element of scope.querySelectorAll(marker.selector)) {
    if (marker.exclude === undefined || element.closest(marker.exclude) === null) element.setAttribute(marker.attribute, "");
  }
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
    if (!parsed.data.enabled) {
      clear();
      return;
    }
    const parts = activeParts(parsed.data);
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
