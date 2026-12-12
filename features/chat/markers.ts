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
// A choice part's value goes on the root too, as `data-gnx-chat-<part>`
// (`data-gnx-chat-tool-chips="outline"`), so its rules can tell the looks
// apart.
//
// Work rows (commands, reads, tools, a delegated agent's steps) carry marks
// while a part that reads them shows (WORK_PARTS): their kind, whether they
// are nested under a delegated agent, and whether BB shows them running; a
// row's header (its step), the element BB dims a finished header with (its
// dim), the detail in the header (its label: code for a command, file or link,
// text for a description, by BB's icon for the step), and a summary's list of
// steps (its tree). With no such part showing there are no work marks and no
// attribute is watched.
//
// Hot-path rules: one MutationObserver, and only while a part shows. Its
// callback only queues, into two sets. The first holds the added elements,
// and the parent of a child change when that parent is a kind marked by its
// children (a banner stack gaining its first banner or losing its last); each
// is scanned for every marker. The second holds work rows whose own marks may
// have changed: a row whose id changed, the row around a child change, and the
// row around a class change that adds or drops BB's shimmer. Only a row's own
// marks are re-read, from its id and its header, never its subtree, so output
// streaming into a command costs the same whatever its length. A class change
// that is not the shimmer is dropped on a string test. A message row is never
// queued for its own text. One animation frame checks everything queued since
// the last one, so a burst or streaming text costs one pass per frame at most.
// No :has().
//
// Two things do not wait for the frame. The unread marker is re-checked in the
// callback itself, when a record touched a divider or the row after one, so a
// divider BB moves is marked or let go of before the frame that paints the
// move. And nothing reads the page's animations: a loader's phase is a custom
// property per period on its icon holder (styles.ts LOADER_PERIODS), written
// in the frame its loader mark goes on, from the document timeline, never on
// a re-mark; a setting that restarts one period's animations rewrites that
// period alone.
import { CHAT_PARTS, activeParts, chatSettings, type ChatPart, type ChatSettings } from "./model";
import { CHAT_CSS, LOADER_PERIODS, loaderPeriod, phaseProperty } from "./styles";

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
/** On a work row's header (a button, or a file read's line): the row's kind. */
export const CHAT_STEP_ATTRIBUTE = "data-gnx-chat-step";
/** On the element BB dims a finished work row's header with: a button's content, or a line step's box. */
export const CHAT_DIM_ATTRIBUTE = "data-gnx-chat-dim";
/**
 * On the detail in a work row's header: `code` for a literal (a command, tool
 * name, file or link), `text` for a description ("files in features").
 */
export const CHAT_LABEL_ATTRIBUTE = "data-gnx-chat-label";
/** On a summary row's list of steps. */
export const CHAT_TREE_ATTRIBUTE = "data-gnx-chat-tree";

/** On a running step's icon holder (the span with its icon and title): the loader replaces the icon. */
export const CHAT_ICON_ATTRIBUTE = "data-gnx-chat-icon";
/** On a running step's verb while BB shines it: the shimmer part's band. */
export const CHAT_SHINE_ATTRIBUTE = "data-gnx-chat-shine";
/** On BB's unread divider when the first unread row is a step whose header carries the label instead. */
export const CHAT_UNREAD_ATTRIBUTE = "data-gnx-chat-unread";
/** On the header of that first unread step: "New" follows its label. */
export const CHAT_UNREAD_STEP_ATTRIBUTE = "data-gnx-chat-unread-step";

/** The root attribute holding a choice part's value: `toolChips` → `data-gnx-chat-tool-chips`. */
export function chatVariantAttribute(part: ChatPart): string {
  return `${CHAT_ROOT_ATTRIBUTE}-${part.replace(/[A-Z]/g, (letter) => `-${letter.toLowerCase()}`)}`;
}
const CHOICE_PARTS = CHAT_PARTS.filter((part) => chatSettings.leaves[part].kind === "choice");

/** BB's unread divider: its own window item, keyed `divider:<id>`, just before the first unread row. */
const UNREAD_DIVIDER = '[data-timeline-window-key^="divider:"]';
const isUnreadDivider = (node: Node | null): boolean =>
  node !== null && node.nodeType === 1 && ((node as Element).getAttribute("data-timeline-window-key") ?? "").startsWith("divider:");

/** A timeline row; its id names the row's kind. */
const TIMELINE_ROW = "[data-timeline-row-id]";
const ROW_ID = "data-timeline-row-id";
/**
 * BB's running shimmer, on the verb in a running row's header: BB 0.51's class, or BB 0.52's motion
 * hook, data-motion="shine" (set with its class bb-motion-shine, and dropped with it).
 */
const SHINE = "animate-shine";
const MOTION = "data-motion";
const RUNNING = `.${SHINE}, [${MOTION}="shine"]`;
const HAS_SHINE = /(^|\s)animate-shine(\s|$)/;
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
/**
 * The parts that read the work marks. The controller marks work rows, and
 * watches class changes for the run state, only while one of these shows.
 */
export const WORK_PARTS: readonly ChatPart[] = ["workRows", "treeLines", "monoLabels", "toolChips", "loader", "shimmer", "unreadMarker"];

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

const PERIODS: readonly number[] = Object.values(LOADER_PERIODS);

/**
 * The phase for animations of `period` ms that start at timeline time `now`:
 * a negative delay that puts them where they would be had they started at the
 * timeline's zero, so every loader of a period moves together.
 */
export const phaseValue = (now: number, period: number): string => `${-Math.round(now % period)}ms`;

/** Drops a holder's phase properties, and the style attribute when they were all it held. */
function clearPhase(holder: Element): void {
  const style = (holder as HTMLElement).style;
  if (style === undefined) return;
  for (const period of PERIODS) style.removeProperty(phaseProperty(period));
  if (holder.getAttribute("style") === "") holder.removeAttribute("style");
}

/** What marking tells the phase writer about a step's icon holder. */
interface PhaseSink {
  /** Its loader mark went on: every period is written at the next frame. */
  started(holder: Element): void;
  /** Its verb's shimmer mark went on while the loader mark stayed: the shimmer period is written. */
  shone(holder: Element): void;
  /** Its loader mark came off: its properties go. */
  stopped(holder: Element): void;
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

const ROW_MARKS = [CHAT_WORK_ATTRIBUTE, CHAT_NESTED_ATTRIBUTE, CHAT_RUNNING_ATTRIBUTE];
const WORK_MARKS = [
  ...ROW_MARKS,
  CHAT_STEP_ATTRIBUTE,
  CHAT_DIM_ATTRIBUTE,
  CHAT_LABEL_ATTRIBUTE,
  CHAT_TREE_ATTRIBUTE,
  CHAT_ICON_ATTRIBUTE,
  CHAT_SHINE_ATTRIBUTE,
];
const UNREAD_MARKS = [CHAT_UNREAD_ATTRIBUTE, CHAT_UNREAD_STEP_ATTRIBUTE];

/**
 * BB 0.51's icons for a step whose detail is a literal: a raw command or tool
 * name (Terminal), a file read (FileText) or change (EditFile), a skill's file
 * (Zap), a fetched link (Globe). BB picks the icon from what it parsed, so a
 * command it words as a description gets that description's icon instead
 * (Folder: "files in features"; Search: "for x in y"). Any other icon, a
 * tool's own glyph included, or none, reads as text.
 */
const CODE_ICONS = new Set(["Terminal", "FileText", "EditFile", "Zap", "Globe"]);

interface RowParts {
  /** The header: the button in `.group/timeline-row`, or a file read's line. */
  step: Element | null;
  /** What BB dims once the step finishes: the button's content, or the line step's box. */
  dim: Element | null;
  /** BB's icon for the step, by name (`data-icon`). */
  icon: string | null;
  /** The detail in the header's title, after the verb. */
  label: Element | null;
  /** The body's list of rows. */
  list: Element | null;
}

/**
 * A row's own parts, found by walking down a fixed path, never by a subtree
 * scan, so a row with a long body costs the same as a short one. BB 0.51
 * renders a row as a box holding `.group/timeline-row` (the header button),
 * then the body (a grid, then an overflow box, then a padded box holding the
 * row list, or in a delegated agent a scroll box, its area and a box holding
 * the list) as its sibling. A step with nothing to open (a file read, an
 * agent's command) has a box holding only its line. The header
 * holds a span, then a span holding the icon and the title; the title holds
 * the verb, the detail and, while running, the elapsed time. A finished
 * button's content span carries BB's dimming, as a line step's box does.
 */
function rowParts(row: Element): RowParts {
  const box = row.firstElementChild;
  const top = box?.firstElementChild ?? null;
  let step: Element | null = null;
  if (top?.classList.contains("group/timeline-row")) step = top.firstElementChild?.tagName === "BUTTON" ? top.firstElementChild : null;
  else if (top?.tagName === "DIV" && top.firstElementChild?.tagName === "SPAN") step = top;
  const content = step?.firstElementChild?.firstElementChild ?? null;
  const dim = step === null ? null : step.tagName === "BUTTON" ? content : box!;
  let title: Element | null = null;
  let icon: string | null = null;
  for (const child of content?.children ?? []) {
    if (child.hasAttribute("title")) title = child;
    else if (child.hasAttribute("data-icon")) icon = child.getAttribute("data-icon");
  }
  const label = title !== null && title.children.length >= 2 ? title.children[1]! : null;
  // Stale label marks on the title's other children (a verb re-rendered in place).
  for (const child of title?.children ?? []) if (child !== label) child.removeAttribute(CHAT_LABEL_ATTRIBUTE);
  let inner = box?.children[1]?.firstElementChild?.firstElementChild?.firstElementChild ?? null;
  // A summary inside a delegated agent holds its list in a scroll box: the area's second child.
  if (inner?.getAttribute("data-detail-scroll") === "summary") inner = inner.firstElementChild?.children[1]?.firstElementChild ?? null;
  const list = inner?.hasAttribute("data-timeline-row-list") ? inner : null;
  return { step, dim, icon, label, list };
}

const setMark = (element: Element, attribute: string, value: string) => {
  if (element.getAttribute(attribute) !== value) element.setAttribute(attribute, value);
};

/** Sets a row's work marks from its id and header. */
function markWorkRow(row: Element, phases: PhaseSink): void {
  const id = row.getAttribute(ROW_ID) ?? "";
  const kind = workKind(id);
  if (kind === null) {
    // Only a row that was work has marks to drop; a message row is not walked.
    if (!row.hasAttribute(CHAT_WORK_ATTRIBUTE)) return;
    for (const attribute of ROW_MARKS) row.removeAttribute(attribute);
    const { step, dim, label, list } = rowParts(row);
    step?.removeAttribute(CHAT_STEP_ATTRIBUTE);
    dim?.removeAttribute(CHAT_DIM_ATTRIBUTE);
    label?.removeAttribute(CHAT_LABEL_ATTRIBUTE);
    list?.removeAttribute(CHAT_TREE_ATTRIBUTE);
    markRunningParts(step, null, phases);
    return;
  }
  setMark(row, CHAT_WORK_ATTRIBUTE, kind);
  const depth = nestingDepth(id);
  if (depth > 0) setMark(row, CHAT_NESTED_ATTRIBUTE, String(depth));
  else row.removeAttribute(CHAT_NESTED_ATTRIBUTE);
  const { step, dim, icon, label, list } = rowParts(row);
  if (step !== null) setMark(step, CHAT_STEP_ATTRIBUTE, kind);
  if (dim !== null) setMark(dim, CHAT_DIM_ATTRIBUTE, "");
  // A running summary's title splits "Running" from its count; a count is not a detail.
  if (label !== null) {
    if (kind === "summary") label.removeAttribute(CHAT_LABEL_ATTRIBUTE);
    else setMark(label, CHAT_LABEL_ATTRIBUTE, icon !== null && CODE_ICONS.has(icon) ? "code" : "text");
  }
  if (list !== null) {
    // BB draws a delegated agent's tree line itself; a summary's list gets ours.
    if (kind === "summary") setMark(list, CHAT_TREE_ATTRIBUTE, "");
    else list.removeAttribute(CHAT_TREE_ATTRIBUTE);
  }
  const shine = step?.querySelector(RUNNING) ?? null;
  markRunningParts(step, shine, phases);
  const running = shine !== null;
  const was = row.hasAttribute(CHAT_RUNNING_ATTRIBUTE);
  if (running && !was) row.setAttribute(CHAT_RUNNING_ATTRIBUTE, "");
  if (!running && was) row.removeAttribute(CHAT_RUNNING_ATTRIBUTE);
}

/**
 * A step's running parts, from its own header only: while BB shines its verb
 * (`shine`), the verb carries the shimmer mark and the span holding the icon
 * and title the loader mark. A verb re-rendered in place, or a step that
 * finished, drops them. `phases` hears only of a mark that comes or goes, never
 * of one that stays, so a row streaming output writes no phase.
 */
function markRunningParts(step: Element | null, shine: Element | null, phases: PhaseSink): void {
  if (step === null) return;
  const holder = step.firstElementChild?.firstElementChild ?? null;
  let started = false;
  if (holder !== null) {
    const was = holder.hasAttribute(CHAT_ICON_ATTRIBUTE);
    if (shine !== null && !was) {
      holder.setAttribute(CHAT_ICON_ATTRIBUTE, "");
      phases.started(holder);
      started = true;
    } else if (shine === null && was) {
      holder.removeAttribute(CHAT_ICON_ATTRIBUTE);
      phases.stopped(holder);
    }
  }
  for (const element of step.querySelectorAll(`[${CHAT_SHINE_ATTRIBUTE}]`)) if (element !== shine) element.removeAttribute(CHAT_SHINE_ATTRIBUTE);
  if (shine !== null && !shine.hasAttribute(CHAT_SHINE_ATTRIBUTE)) {
    shine.setAttribute(CHAT_SHINE_ATTRIBUTE, "");
    // A verb re-rendered in place starts its band afresh; the holder it inherits from keeps its loader.
    if (!started && holder !== null && holder.contains(shine)) phases.shone(holder);
  }
}

/**
 * Where "New" goes on a step: the span inside its header that holds the icon
 * and title, a button's or a line step's. The button keeps its full width, and
 * the span sits outside the element BB fades a finished button's content with.
 */
function unreadHeader(row: Element): Element | null {
  return rowParts(row).step?.firstElementChild ?? null;
}

/** Marks the work rows in `scope`, itself included. */
function markWorkWithin(scope: Element, phases: PhaseSink): void {
  if (scope.matches(TIMELINE_ROW)) markWorkRow(scope, phases);
  for (const row of scope.querySelectorAll(TIMELINE_ROW)) markWorkRow(row, phases);
}

/** The work row a mutation inside it belongs to, if any. */
function workRowAround(node: Node): Element | null {
  const element = isElement(node) ? node : node.parentElement;
  const row = element?.closest(TIMELINE_ROW) ?? null;
  return row !== null && workKind(row.getAttribute(ROW_ID) ?? "") !== null ? row : null;
}

export interface ChatMarkersOptions {
  /** The parts that read the work marks; WORK_PARTS unless a test stands one in. */
  workParts?: readonly ChatPart[];
}

export function createChatMarkers(options: ChatMarkersOptions = {}): ChatMarkers {
  const workParts = options.workParts ?? WORK_PARTS;
  let disposed = false;
  let warnedInvalid = false;
  /** The markers whose part shows. */
  let live: ChatMarker[] = [];
  let style: HTMLStyleElement | null = null;
  let observer: MutationObserver | null = null;
  let frame: number | null = null;
  /** Whether a part that reads the work marks shows: work rows are marked and class changes watched. */
  let watchingWork = false;
  /** Subtrees to scan: added elements and parents marked by their children. */
  const queued = new Set<Element>();
  /** Work rows whose own marks may have changed; their subtrees are not scanned. */
  const workQueued = new Set<Element>();
  /** Whether the unread marker shows; and whether a mutation touched an unread divider or the row after one. */
  let unreadOn = false;
  let unreadDirty = false;
  /** The elements the unread marker has marked, so a re-check drops stale marks without a scan. */
  const unreadMarked = new Set<Element>();
  /** Icon holders carrying the loader mark: their phase properties are this controller's. */
  const phased = new Set<Element>();
  /** For the next frame: holders to write every period on, holders to write the shimmer period on, and periods to rewrite on every holder. */
  const phaseAll = new Set<Element>();
  const phaseShimmer = new Set<Element>();
  const rephase = new Set<number>();
  /** The period of the loader's animations while they run, and whether the shimmer's run: a change restarts them. */
  let runningLoader: number | null = null;
  let runningShimmer = false;
  const phases: PhaseSink = {
    started(holder) {
      phased.add(holder);
      phaseAll.add(holder);
    },
    shone(holder) {
      phaseShimmer.add(holder);
    },
    stopped(holder) {
      phased.delete(holder);
      phaseAll.delete(holder);
      phaseShimmer.delete(holder);
      clearPhase(holder);
    },
  };
  const phasesPending = () => phaseAll.size > 0 || phaseShimmer.size > 0 || (rephase.size > 0 && phased.size > 0);

  /**
   * Writes the queued phases, in the frame whose style starts their
   * animations: a holder marked this frame, or one whose period restarted. A
   * holder that left the page is dropped. With no timeline time (no frame)
   * they wait for the next frame.
   */
  function writePhases(): void {
    for (const holder of phased) {
      if (!holder.isConnected) {
        phased.delete(holder);
        phaseAll.delete(holder);
        phaseShimmer.delete(holder);
      }
    }
    if (!phasesPending()) return;
    const now = document.timeline?.currentTime;
    if (typeof now !== "number") return;
    const write = (holder: Element, period: number) => (holder as HTMLElement).style?.setProperty(phaseProperty(period), phaseValue(now, period));
    for (const holder of phaseAll) for (const period of PERIODS) write(holder, period);
    for (const holder of phaseShimmer) if (!phaseAll.has(holder)) write(holder, LOADER_PERIODS.shimmer);
    for (const period of rephase) for (const holder of phased) if (!phaseAll.has(holder)) write(holder, period);
    phaseAll.clear();
    phaseShimmer.clear();
    rephase.clear();
  }

  /**
   * The unread marker: BB's divider is marked, and the header of the step
   * right after it, when that row is a step (a message row keeps BB's divider).
   * Run only when a mutation touched a divider or the row next to one, so it
   * reads the few dividers in the page, not the timeline.
   */
  function markUnread(): void {
    unreadDirty = false;
    const wanted = new Set<Element>();
    if (unreadOn) {
      for (const divider of document.querySelectorAll(UNREAD_DIVIDER)) {
        const next = divider.nextElementSibling;
        const header = next !== null && workKind(next.getAttribute(ROW_ID) ?? "") !== null ? unreadHeader(next) : null;
        if (header === null) continue;
        wanted.add(divider);
        wanted.add(header);
        setMark(divider, CHAT_UNREAD_ATTRIBUTE, "");
        setMark(header, CHAT_UNREAD_STEP_ATTRIBUTE, "");
      }
    }
    for (const element of unreadMarked) {
      if (wanted.has(element)) continue;
      for (const attribute of UNREAD_MARKS) element.removeAttribute(attribute);
      unreadMarked.delete(element);
    }
    for (const element of wanted) unreadMarked.add(element);
  }

  function unmarkUnread(): void {
    for (const attribute of UNREAD_MARKS) for (const element of document.querySelectorAll(`[${attribute}]`)) element.removeAttribute(attribute);
    unreadMarked.clear();
    unreadDirty = false;
  }

  function requestFlush(): void {
    if (frame === null) frame = requestAnimationFrame(flush);
  }

  function flush(): void {
    frame = null;
    const scopes = [...queued].filter((element) => element.isConnected);
    const rows = [...workQueued].filter((element) => element.isConnected);
    queued.clear();
    workQueued.clear();
    for (const marker of live) for (const scope of scopes) markWithin(marker, scope);
    if (!watchingWork) return;
    for (const scope of scopes) markWorkWithin(scope, phases);
    for (const row of rows) markWorkRow(row, phases);
    writePhases();
  }

  /** Queues a work row whose own marks may have changed; returns it, or null. */
  function queueWork(record: MutationRecord): Element | null {
    const target = record.target as Element;
    if (record.type === "attributes") {
      if (record.attributeName === ROW_ID) {
        workQueued.add(target);
        return target;
      }
      // A class or motion change matters only when BB's shimmer comes or goes, in either form.
      if (record.attributeName === MOTION) {
        if ((record.oldValue === "shine") === (target.getAttribute(MOTION) === "shine")) return null;
      } else if (HAS_SHINE.test(record.oldValue ?? "") === target.classList.contains(SHINE)) return null;
    }
    const row = workRowAround(target);
    if (row !== null) workQueued.add(row);
    return row;
  }

  /**
   * Whether a record touched the unread marker's inputs: a divider came, went
   * or moved; the row after one did; a step after one changed; an added
   * subtree holds one (a thread switch); or a marked element left inside a
   * larger removal. Each test is O(1) but the subtree one, which asks the
   * added element alone.
   */
  function touchesUnread(record: MutationRecord, row: Element | null): boolean {
    if (row !== null && isUnreadDivider(row.previousElementSibling)) return true;
    if (record.type !== "childList") return false;
    if (isUnreadDivider(record.previousSibling) || [...record.removedNodes].some(isUnreadDivider)) return true;
    for (const node of record.addedNodes) if (isElement(node) && (isUnreadDivider(node) || node.querySelector(UNREAD_DIVIDER) !== null)) return true;
    return record.removedNodes.length > 0 && [...unreadMarked].some((element) => !element.isConnected);
  }

  function startObserver(): void {
    if (observer !== null) return;
    observer = new MutationObserver((records) => {
      for (const record of records) {
        const row = watchingWork ? queueWork(record) : null;
        if (unreadOn && !unreadDirty) unreadDirty = touchesUnread(record, row);
        if (record.type !== "childList") continue;
        for (const node of record.addedNodes) if (isElement(node)) queued.add(node);
        const target = record.target as Element;
        if (live.some((marker) => marker.withChild !== undefined && target.matches(marker.selector))) {
          queued.add(target);
        }
      }
      // Before the frame that paints the change: the divider and "New" move with BB's own move.
      if (unreadDirty) markUnread();
      if (queued.size > 0 || workQueued.size > 0) requestFlush();
    });
    observer.observe(
      document.body ?? document.documentElement,
      watchingWork
        ? { childList: true, subtree: true, attributes: true, attributeOldValue: true, attributeFilter: ["class", MOTION, ROW_ID] }
        : { childList: true, subtree: true },
    );
  }

  function stopObserver(): void {
    observer?.disconnect();
    observer = null;
    if (frame !== null) cancelAnimationFrame(frame);
    frame = null;
    queued.clear();
    workQueued.clear();
  }

  function unmarkWork(): void {
    for (const holder of phased) clearPhase(holder);
    for (const holder of document.querySelectorAll(`[${CHAT_ICON_ATTRIBUTE}]`)) clearPhase(holder);
    phased.clear();
    phaseAll.clear();
    phaseShimmer.clear();
    rephase.clear();
    for (const attribute of WORK_MARKS) for (const element of document.querySelectorAll(`[${attribute}]`)) element.removeAttribute(attribute);
  }

  function clear(): void {
    stopObserver();
    for (const marker of CHAT_MARKERS) unmark(marker);
    unmarkWork();
    unmarkUnread();
    unreadOn = false;
    watchingWork = false;
    runningLoader = null;
    runningShimmer = false;
    live = [];
    document.documentElement.removeAttribute(CHAT_ROOT_ATTRIBUTE);
    for (const part of CHOICE_PARTS) document.documentElement.removeAttribute(chatVariantAttribute(part));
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
    for (const part of CHOICE_PARTS) {
      if (parts.includes(part)) document.documentElement.setAttribute(chatVariantAttribute(part), String(parsed.data[part]));
      else document.documentElement.removeAttribute(chatVariantAttribute(part));
    }
    if (style === null) {
      style = document.createElement("style");
      style.setAttribute(CHAT_STYLE_ATTRIBUTE, "");
      style.textContent = CHAT_CSS;
      document.head.append(style);
    }
    const next = CHAT_MARKERS.filter((marker) => parts.includes(marker.part));
    const scope = document.body ?? document.documentElement;
    // The observer's options follow the work marks, so it starts again when
    // they come or go; anything it had queued is covered by a full pass.
    const wantWork = parts.some((part) => workParts.includes(part));
    const restart = wantWork !== watchingWork;
    if (restart) stopObserver();
    for (const marker of live) if (!next.includes(marker)) unmark(marker);
    for (const marker of next) if (restart || !live.includes(marker)) markWithin(marker, scope);
    live = next;
    if (wantWork && restart) markWorkWithin(scope, phases);
    if (!wantWork && watchingWork) unmarkWork();
    watchingWork = wantWork;
    // A loader of another period, or one turned on, restarts the loaders' animations; the shimmer turned on, its bands.
    const loader = parts.includes("loader") ? loaderPeriod(String(parsed.data.loader)) : null;
    const shimmer = parts.includes("shimmer");
    if (loader !== null && loader !== runningLoader) rephase.add(loader);
    if (shimmer && !runningShimmer) rephase.add(LOADER_PERIODS.shimmer);
    runningLoader = loader;
    runningShimmer = shimmer;
    const wantUnread = parts.includes("unreadMarker") && wantWork;
    if (wantUnread && (restart || !unreadOn)) {
      unreadOn = true;
      markUnread();
    } else if (!wantUnread && unreadOn) {
      unreadOn = false;
      unmarkUnread();
    }
    startObserver();
    if (phasesPending()) requestFlush();
    else rephase.clear();
  }

  function dispose(): void {
    if (disposed) return;
    disposed = true;
    clear();
  }

  return { apply, dispose };
}
