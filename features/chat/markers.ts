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
// Work rows (commands, reads, tools, a delegated agent's steps) carry
// structural marks while any part shows: their kind, whether they are nested
// under a delegated agent, and whether BB shows them running. Parts that style
// work read these marks; nothing here draws anything.
//
// Hot-path rules: one MutationObserver, and only while a part shows. Its
// callback only queues: the added elements; the parent of a child change when
// that parent is a kind marked by its children (a banner stack gaining its
// first banner or losing its last); and the work row around a child or class
// change inside it (a command starting or finishing). A message row is never
// queued for its own text. One animation frame checks everything queued since
// the last one, so a burst or streaming text costs one pass per frame at most.
// No :has().
import { activeParts, chatSettings, type ChatPart, type ChatSettings } from "./model";
import { CHAT_CSS } from "./styles";

export const CHAT_ROOT_ATTRIBUTE = "data-gnx-chat";
export const CHAT_STYLE_ATTRIBUTE = "data-gnx-chat-style";
export const CHAT_CODE_ATTRIBUTE = "data-gnx-chat-code";
export const CHAT_BANNERS_ATTRIBUTE = "data-gnx-chat-banners";
export const CHAT_PROMPT_ATTRIBUTE = "data-gnx-chat-prompt";
export const CHAT_APPROVAL_ATTRIBUTE = "data-gnx-chat-approval";
export const CHAT_USER_ATTRIBUTE = "data-gnx-chat-user";
export const CHAT_ACTIONS_ATTRIBUTE = "data-gnx-chat-actions";
export const CHAT_SELECTION_ATTRIBUTE = "data-gnx-chat-selection";
/** On a work row: its kind (`summary`, `command`, `file-read`, `delegation`, …). */
export const CHAT_WORK_ATTRIBUTE = "data-gnx-chat-work";
/** On a work row under a delegated agent: how many agents deep it is. */
export const CHAT_NESTED_ATTRIBUTE = "data-gnx-chat-nested";
/** On a work row while its own header shows BB's running shimmer. */
export const CHAT_RUNNING_ATTRIBUTE = "data-gnx-chat-running";

/** A timeline row; its id names the row's kind. */
const TIMELINE_ROW = "[data-timeline-row-id]";
const ROW_ID = "data-timeline-row-id";
/** A row's own header (the body holding nested rows is its sibling), and BB's running shimmer in it. */
const ROW_HEADER = ".group\\/timeline-row";
const RUNNING = ".animate-shine";
/** BB 0.51's work kinds that render as rows. Approvals, questions, forms and workflows are cards. */
const WORK_KINDS = new Set([
  "command",
  "tool",
  "file-read",
  "file-change",
  "search",
  "web-search",
  "web-fetch",
  "image-view",
  "image-generation",
  "plan-steps",
  "extension",
  "delegation",
]);
/** The restyle's own animations; only these are put on one phase. */
const SYNCED_ANIMATION_PREFIX = "gnx-chat-";

/**
 * The work kind a timeline row id names, or null for anything else. BB 0.51's
 * ids: `<thread>:<kind>:<item>`; a summary of a run of rows is
 * `<thread>:<turn>:work-summary:<first row id>`; a delegated agent's rows are
 * `<thread>:delegation:<item>:child:<row id>`, the child read as a row id.
 */
export function workKind(rowId: string): string | null {
  // A summary's own kind comes first; the row id after it may be a delegated child's.
  if (rowId.split(":")[2] === "work-summary") return "summary";
  const child = rowId.lastIndexOf(":child:");
  const own = child === -1 ? rowId : rowId.slice(child + ":child:".length);
  const segments = own.split(":");
  if (segments[2] === "work-summary") return "summary";
  const kind = segments[1] ?? "";
  return WORK_KINDS.has(kind) ? kind : null;
}

/** How many delegated agents deep a row id is. */
const nestingDepth = (rowId: string) => rowId.split(":child:").length - 1;

/**
 * Puts the restyle's own running animations (named `gnx-chat-…`) on one phase,
 * so loaders that start at different times move together. BB's animations are
 * left alone. Nothing to do when motion is reduced: the restyle runs none.
 */
export function syncLoaders(elements: Iterable<Element>): void {
  if (globalThis.matchMedia?.("(prefers-reduced-motion: reduce)").matches) return;
  for (const element of elements) {
    if (typeof element.getAnimations !== "function") continue;
    for (const animation of element.getAnimations({ subtree: true })) {
      const name = (animation as Animation & { animationName?: string }).animationName;
      if (name?.startsWith(SYNCED_ANIMATION_PREFIX) && animation.startTime !== 0) animation.startTime = 0;
    }
  }
}

/** The banner stack: BB's grid above the prompt box. */
const BANNER_STACK = "[data-app-composer] > div.grid";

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
  /** When set, the mark goes on the matching element's parent. */
  markParent?: boolean;
}

/**
 * One row per marker, as BB 0.51 renders each element:
 * - the prompt box is a <form data-promptbox> in the composer, on New thread
 *   and in a thread;
 * - the banners above the prompt box (child threads, background commands) are
 *   each a <section aria-label> in one grid, which BB renders even when it
 *   holds none. Approval, question and plan-review cards are sections in the
 *   same grid, told apart by BB's test id; the same cards drawn inline inside
 *   a child-threads banner stay BB's;
 * - a message body (a user's or an assistant's, streaming or not) is a
 *   markdown preview inside the row's message column; inline code is a <code>
 *   there, and a code block a <code> inside a <pre>. The same markdown
 *   renderer also draws file previews and plan-review cards, outside any
 *   message column, and those stay BB's. A user's message is the rounded box
 *   in a column aligned to the end, which an assistant's column never is;
 * - under a message, its actions are icon buttons in one row, which always
 *   ends with the "Message actions" overflow button; the row is its parent;
 * - the menu over selected text is a Radix popover in a portal at the end of
 *   the body: role="group", labelled "Selection actions".
 */
export const CHAT_MARKERS: readonly ChatMarker[] = [
  {
    part: "promptBar",
    attribute: CHAT_PROMPT_ATTRIBUTE,
    selector: "[data-app-composer] form[data-promptbox]",
  },
  {
    part: "mergedBanners",
    attribute: CHAT_BANNERS_ATTRIBUTE,
    selector: BANNER_STACK,
    withChild: ":scope > section[aria-label]",
  },
  {
    part: "approvalCard",
    attribute: CHAT_APPROVAL_ATTRIBUTE,
    selector: ["approval-banner", "user-question-banner", "plan-review-banner"]
      .map((id) => `${BANNER_STACK} > section[data-testid="${id}"]`)
      .join(", "),
  },
  {
    part: "userBubbles",
    attribute: CHAT_USER_ATTRIBUTE,
    selector: "[data-message-column] > .ml-auto > .items-end > .rounded-xl",
  },
  {
    part: "codeChips",
    attribute: CHAT_CODE_ATTRIBUTE,
    selector: "[data-message-column] [data-markdown-preview] code",
    exclude: "pre",
  },
  {
    part: "messageActions",
    attribute: CHAT_ACTIONS_ATTRIBUTE,
    selector: '[data-message-column] button[aria-label="Message actions"]',
    markParent: true,
  },
  {
    part: "selectionPill",
    attribute: CHAT_SELECTION_ATTRIBUTE,
    selector: '[role="group"][aria-label="Selection actions"]',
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
  const target = marker.markParent ? element.parentElement : element;
  if (target === null) return;
  if (wanted) target.setAttribute(marker.attribute, "");
  else target.removeAttribute(marker.attribute);
}

function markWithin(marker: ChatMarker, scope: Element): void {
  if (scope.matches(marker.selector)) check(marker, scope);
  for (const element of scope.querySelectorAll(marker.selector)) check(marker, element);
}

function unmark(marker: ChatMarker): void {
  for (const element of document.querySelectorAll(`[${marker.attribute}]`)) element.removeAttribute(marker.attribute);
}

const WORK_MARKS = [CHAT_WORK_ATTRIBUTE, CHAT_NESTED_ATTRIBUTE, CHAT_RUNNING_ATTRIBUTE];

/** Sets a row's work marks from its id and header. Returns true when it has just started running. */
function markWorkRow(row: Element): boolean {
  const id = row.getAttribute(ROW_ID) ?? "";
  const kind = workKind(id);
  if (kind === null) {
    for (const attribute of WORK_MARKS) row.removeAttribute(attribute);
    return false;
  }
  if (row.getAttribute(CHAT_WORK_ATTRIBUTE) !== kind) row.setAttribute(CHAT_WORK_ATTRIBUTE, kind);
  const depth = nestingDepth(id);
  if (depth > 0) row.setAttribute(CHAT_NESTED_ATTRIBUTE, String(depth));
  else row.removeAttribute(CHAT_NESTED_ATTRIBUTE);
  const running = row.querySelector(ROW_HEADER)?.querySelector(RUNNING) != null;
  const was = row.hasAttribute(CHAT_RUNNING_ATTRIBUTE);
  if (running && !was) row.setAttribute(CHAT_RUNNING_ATTRIBUTE, "");
  if (!running && was) row.removeAttribute(CHAT_RUNNING_ATTRIBUTE);
  return running && !was;
}

/** Marks the work rows in `scope` (itself included); returns the rows that have just started running. */
function markWorkWithin(scope: Element, started: Element[]): void {
  if (scope.matches(TIMELINE_ROW) && markWorkRow(scope)) started.push(scope);
  for (const row of scope.querySelectorAll(TIMELINE_ROW)) if (markWorkRow(row)) started.push(row);
}

/** The work row a mutation inside it belongs to, if any. */
function workRowAround(node: Node): Element | null {
  const element = isElement(node) ? node : node.parentElement;
  const row = element?.closest(TIMELINE_ROW) ?? null;
  return row !== null && workKind(row.getAttribute(ROW_ID) ?? "") !== null ? row : null;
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
    const started: Element[] = [];
    for (const scope of scopes) markWorkWithin(scope, started);
    if (started.length > 0) syncLoaders(started);
  }

  function startObserver(): void {
    if (observer !== null) return;
    observer = new MutationObserver((records) => {
      for (const record of records) {
        const target = record.target as Element;
        // A work row's own id changed, or something inside a work row changed (a command starting or finishing).
        const row = record.type === "attributes" && record.attributeName === ROW_ID ? target : workRowAround(target);
        if (row !== null) queued.add(row);
        if (record.type !== "childList") continue;
        for (const node of record.addedNodes) if (isElement(node)) queued.add(node);
        if (live.some((marker) => marker.withChild !== undefined && target.matches(marker.selector))) {
          queued.add(target);
        }
      }
      if (queued.size > 0 && frame === null) frame = requestAnimationFrame(flush);
    });
    observer.observe(document.body ?? document.documentElement, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ["class", ROW_ID],
    });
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
    for (const attribute of WORK_MARKS) for (const element of document.querySelectorAll(`[${attribute}]`)) element.removeAttribute(attribute);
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
    const scope = document.body ?? document.documentElement;
    for (const marker of live) if (!next.includes(marker)) unmark(marker);
    for (const marker of next) if (!live.includes(marker)) markWithin(marker, scope);
    live = next;
    // Work marks are structural: they stay while any part shows.
    if (observer === null) markWorkWithin(scope, []);
    startObserver();
  }

  function dispose(): void {
    if (disposed) return;
    disposed = true;
    clear();
  }

  return { apply, dispose };
}
