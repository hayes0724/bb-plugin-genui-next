// BB 0.51's DOM as the browser probes select it: one entry per hook, each with the fixture regions
// (test/browser/fixtures/bb-0.51.0/) it must match in and how many times: a count, "some" (one or
// more), or 0. bb-dom.test.ts checks every entry against the captured fixtures.
//
// The runner and the probe tests put this file before each probe, so a probe's own code reads
// BB.<entry>.css. An evaluate callback runs in the page, where BB does not exist: pass it the
// selector as an argument, page.evaluate((sel) => …, BB.entry.css), never name BB inside it.
// An entry whose css is a function takes a value (an id); resolve it before it crosses.
const BB = Object.freeze({
  // The thread page: its timeline panel, scroller and reading column.
  timelinePanel: { css: '[id="thread-detail-timeline-panel"]', in: { "thread.column": 1, "timeline.running": 1, "timeline.running.chat-on": 1, "timeline.unread": 1 } },
  threadScroller: { css: ".thread-scrollbar", in: { "thread.column": 1 } },
  messageColumn: { css: "[data-message-column]", in: { "message.prose": "some" } },
  readingColumn: { css: ".thread-scrollbar > div > .mx-auto", in: { "thread.column": 1 } },
  footerColumn: { css: "[data-scroll-footer] > .bg-background > .mx-auto", in: { "thread.column": 1 } },
  markdownParagraph: { css: "[data-markdown-preview] p", in: { "message.prose": "some" } },
  markdownPreview: { css: "[data-markdown-preview]", in: { "message.prose": "some" } },
  // An agent reply's prose: BB tracks a text selection (the Selection actions pill) only inside this
  // wrapper, which the person's own message doesn't have.
  agentProse: { css: "[data-sidebar-swipe-selectable] [data-markdown-preview] p", in: { "message.prose": 11 } },
  scrollFooter: { css: "[data-scroll-footer]", in: { "thread.column": 1 } },
  // Where BB mounts genui-next's fence in a reply: the code fence's placeholder holds the plugin's root.
  fenceMount: { css: '[data-code-fence-placeholder] [data-bb-plugin="genui-next"]', in: { "thread.column": 1, "message.prose": 1, "timeline.unread": 0, "composer.empty": 0 } },
  userBubble: { css: "[data-message-column] > .ml-auto > .items-end > .rounded-xl", in: { "message.prose": "some" } },
  copyMessage: { css: '[data-message-column] button[aria-label="Copy message"]', in: { "message.prose": 3, "composer.empty": 0 } },
  messageActions: { css: '[data-message-column] button[aria-label="Message actions"]', in: { "message.prose": "some" } },
  selectionActions: { css: '[role="group"][aria-label="Selection actions"]', in: { "selection.pill": 1, "message.prose": 0 } },

  // The New thread page's panel. Its id is also written onto a stray element (roundtrip.js).
  newThreadPanel: { css: '[id="root-compose-main-panel"]', id: "root-compose-main-panel", in: { newThread: 1 } },

  // The timeline: its rows, the running step's shining verb and BB's step icon, the unread divider.
  timelineRow: { css: "[data-timeline-row-id]", attr: "data-timeline-row-id", in: { "timeline.running": "some", "timeline.finished": "some", "timeline.unread": "some" } },
  // A row's folded disclosure: a button with text and no aria-label (a message's "Message actions" menu
  // button is also aria-expanded, but labelled). The environment row ("Provisioned thread") is one too,
  // first in a running thread, so a turn's own steps are these inside its bundle (rowListBundle).
  foldedSteps: { css: '[data-timeline-row-id] button[aria-expanded="false"]:not([aria-label])', in: { "timeline.running": 3, "timeline.unread": 1, "timeline.finished": 0, "message.prose": 0 } },
  // The running verb: a running bundle shines twice, its header ("Running 2 commands") first and then
  // its running step, so the first match is the header, not the step. BB 0.51 shines it with the class
  // animate-shine; 0.52 with its motion hook's data-motion="shine" (and class bb-motion-shine).
  runningVerb: { css: '[data-timeline-row-id] :is(.animate-shine, [data-motion="shine"])', in: { "timeline.running": 2, "timeline.finished": 0 } },
  // A bundle's own row, which holds its steps' rows: BB ids it <thread>:<turn>:work-summary:<first row>
  // (markers.ts reads a row's kind from its id the same way). A running step's verb is one outside it.
  summaryRow: { css: '[data-timeline-row-id*=":work-summary:"]', in: { "timeline.running": 1, "timeline.running.chat-on": 1, "timeline.finished": 0, "timeline.unread": 0 } },
  stepIcon: { css: "[data-icon]", attr: "data-icon", in: { "timeline.running": "some" } },
  // Every thread page holds a hidden "Working..." placeholder that shines (height and opacity 0), so a
  // shine is no sign of a running turn: a finished one has it too.
  shine: { css: ':is(.animate-shine, [data-motion="shine"])', in: { "timeline.running": "some", "timeline.finished": 1 } },
  rowListTop: { css: '[data-timeline-row-list="top-level"]', in: { "timeline.running": "some" } },
  // A delegated step's own rows, inside its opened details. An opened command step shows only its
  // command (timeline.running.open), so none is captured yet: timeline.delegation.open needs a turn
  // that delegates.
  rowListNested: { css: '[data-timeline-row-list="nested"]', in: { "timeline.delegation.open": "some", "timeline.running.open": 0 } },
  // A running turn's steps, bundled; a finished turn folds them into its summary row.
  rowListBundle: { css: '[data-timeline-row-list="bundle"]', in: { "timeline.running": 1, "timeline.finished": 0 } },
  unreadDivider: { css: '[data-timeline-window-key^="divider:"]', attr: "data-timeline-window-key", in: { "timeline.unread": 1, "timeline.running": 0 } },

  // The sidebar's thread rows: the link is an overlay, its title is in a sibling span.
  sidebarRow: { css: "a[data-sidebar-thread-id]", attr: "data-sidebar-thread-id", in: { "sidebar.threads": "some" } },
  // The row's title: the link itself is an empty overlay; this sibling carries the title whole as its title.
  sidebarTitle: { css: ".bb-thread-title", in: { "sidebar.threads": 4, "composer.empty": 0 } },
  sidebarRowOf: { css: (id) => `a[data-sidebar-thread-id="${id}"]`, sample: "thr_0001", in: { "sidebar.threads": 1 } },
  // The thread list, and one whole row (its link, title and controls): test pages copy a captured row.
  sidebarSection: { css: "[data-sidebar-sticky-section]", in: { "sidebar.threads": 1, "composer.empty": 0 } },
  sidebarRowBox: { css: "[data-sidebar-rename-row]", in: { "sidebar.threads": 4, "composer.empty": 0 } },

  // The composer.
  composer: { css: "[data-app-composer]", in: { "composer.empty": 1, newThread: 1 } },
  composerEditor: { css: '[data-app-composer] [contenteditable="true"]', in: { "composer.empty": 1, "composer.text": 1 } },
  // Any contenteditable in the composer: the editor, and a mention chip's [contenteditable="false"].
  composerEditable: { css: "[data-app-composer] [contenteditable]", in: { "composer.empty": 1, "composer.chips": "some" } },
  // The composer's menu buttons, the send menu's among them.
  // The message box's anchor: the "@" menu, above the editor; the banner stack sits outside it.
  composerAnchor: { css: "[data-follow-up-composer-anchor]", in: { "composer.empty": 1, "mention.at": 1, "sidebar.threads": 0 } },
  followUpComposer: { css: "[data-follow-up-composer]", in: { "composer.empty": 1 } },
  promptbox: { css: "form[data-promptbox]", in: { "composer.empty": 1 } },
  promptForm: { css: "[data-app-composer] form[data-promptbox]", in: { "composer.empty": 1 } },
  promptboxSubmit: { css: "[data-promptbox-submit-action]", in: { "composer.text": "some" } },
  promptboxActionRow: { css: "[data-promptbox-action-row]", in: { "composer.empty": 1 } },
  // The empty prompt's hint, painted as its empty paragraph's ::before.
  emptyPrompt: { css: ".ProseMirror p.is-editor-empty:first-child", in: { "composer.empty": 1, "composer.text": 0 } },

  // The banner stack above the composer, and its banners (BB's data-testid ends in -banner).
  bannerStack: { css: "[data-app-composer] > div.grid", in: { "composer.empty": 1, "banner.approval": 1 } },
  bannerCard: { css: "[data-app-composer] > div.grid > section[aria-label]", in: { "banner.approval": 1, "banner.child": 1 } },
  banner: { css: '[data-app-composer] > div.grid > section[data-testid$="-banner"]', in: { "banner.approval": 1 } },
  approvalBanner: { css: 'section[data-testid="approval-banner"]', in: { "banner.approval": 1, "banner.child": 0 } },
  userQuestionBanner: { css: 'section[data-testid="user-question-banner"]', in: { "banner.userQuestion": 1, "banner.approval": 0 } },
  planReviewBanner: { css: 'section[data-testid="plan-review-banner"]', in: { "banner.planReview": 1, "banner.approval": 0 } },
  composerMenuButton: { css: '[data-app-composer] button[aria-haspopup="menu"]', in: { "composer.text": "some" } },
  // A mention: the menu renders inside the composer with no ARIA roles, so its "Threads" heading is
  // found by text; a picked thread becomes a chip the editor can't edit.
  mentionHeading: { css: "[data-app-composer] *", text: "Threads", in: { "mention.at": "some", "mention.query": "some", "composer.text": 0 } },
  mentionChip: { css: '[data-app-composer] [contenteditable="false"]', in: { "composer.chips": 1, "composer.text": 0 } },
  // The menu itself, and its rows: a button titled with what it offers (threads, then projects).
  mentionMenu: { css: "[data-promptbox-typeahead-menu]", in: { "mention.at": 1, "mention.query": 1, "composer.empty": 0 } },
  mentionRow: { css: "[data-promptbox-typeahead-menu] button[title]", in: { "mention.at": 3, "mention.query": 2, "composer.empty": 0 } },

  // Menus and dialogs, which BB renders outside the composer.
  menu: { css: '[role="menu"]', in: { "send.menu": 1, "menu.palette": 1 } },
  sendLaterItem: { css: '[role="menu"] [role="menuitem"]', text: "Send later", in: { "send.menu": 1 } },
  dialog: { css: '[role="dialog"]', in: { "dialog.sendLater": 1 } },
  followUpEditor: { css: "[data-follow-up-composer] [contenteditable]", in: { "composer.empty": 1, "composer.text": 1 } },

  // The terminal.
  // The thread's right panel: its show or hide toggle and its toolbar of tabs.
  // Its label is "Show right panel" or "Hide right panel" with the shortcut after it; with the panel
  // open the page has both, so a probe picks the one it needs by its label.
  rightPanelToggle: { css: 'button[aria-label*="right panel"]', in: { "terminal.open": 2 } },
  // The toggle that opens it: a thread with the panel shut shows only this one.
  rightPanelShow: { css: 'button[aria-label^="Show right panel"]', in: { "terminal.open": 1, "thread.column": 1, "timeline.finished": 1, "composer.empty": 0 } },
  // The open panel itself, which holds the Hide toggle, the toolbar and the terminal; a shut panel has none.
  secondaryPanel: { css: '[id="thread-detail-secondary-panel"]', in: { "terminal.open": 1, "thread.column": 0 } },
  panelToolbar: { css: '[role="toolbar"]', in: { "terminal.open": "some" } },
  terminalCanvas: { css: ".xterm canvas", in: { "terminal.open": "some" } },

  // BB's palette menu button.
  paletteButton: { css: 'button[aria-label="Palette"]', in: { "settings.appearance": 1 } },
});

// The computed styles the probes read (getComputedStyle). The DOM capture records them on every element
// of a region as data-computed JSON, and on an element's ::before, where it has content, as
// data-computed-before; <html>'s inherited ones go in the fixture index. A value is written only where
// the cascade doesn't imply it, and bb-page.ts computedOf reads them back the same way:
// - inherited: omitted where it equals the parent's (a ::before's parent is its element);
// - initial: omitted where it equals this ("currentcolor": the element's own color);
// - only: "::before" for a property recorded on a ::before alone.
// font-family is its first family only. Reviewed by hand: bb-dom.test.ts fails on a probe that reads a
// property statically that isn't here. The dynamic reads come from their sources: leaf-parity's table of
// parts, columns.js's theme colours (--background, --foreground), chat-motion's phases.
const COMPUTED = Object.freeze({
  "font-family": { inherited: true },
  "font-size": { inherited: true },
  color: { inherited: true },
  "accent-color": { inherited: true },
  "--background": { inherited: true },
  "--foreground": { inherited: true },
  "--canvas": { inherited: true },
  "--component": { inherited: true },
  "--font-mono": { inherited: true },
  "--font-terminal": { inherited: true },
  "--gnx-chat-phase-650": { inherited: true },
  "--gnx-chat-phase-950": { inherited: true },
  "--gnx-chat-phase-1400": { inherited: true },
  display: { initial: "inline" },
  content: { initial: "normal" },
  opacity: { initial: "1" },
  "background-color": { initial: "rgba(0, 0, 0, 0)" },
  "background-image": { initial: "none" },
  "padding-top": { initial: "0px" },
  "padding-right": { initial: "0px" },
  "padding-bottom": { initial: "0px" },
  "padding-left": { initial: "0px" },
  "margin-bottom": { initial: "0px" },
  gap: { initial: "normal" },
  "grid-template-columns": { initial: "none" },
  "box-shadow": { initial: "none" },
  overflow: { initial: "visible" },
  "overflow-x": { initial: "visible" },
  "overflow-y": { initial: "visible" },
  "border-top-left-radius": { initial: "0px" },
  "border-top-color": { initial: "currentcolor" },
  "outline-color": { initial: "currentcolor" },
  "outline-style": { initial: "none" },
  "outline-width": { initial: "0px" },
  "backdrop-filter": { initial: "none" },
  "mask-image": { initial: "none" },
  "-webkit-mask-image": { initial: "none" },
  "object-fit": { initial: "fill" },
  "animation-name": { initial: "none" },
  "animation-duration": { initial: "0s" },
  "animation-delay": { initial: "0s" },
  // The loader's box: read on a ::before only, so recorded only there (an element's would be layout).
  width: { initial: "auto", only: "::before" },
  height: { initial: "auto", only: "::before" },
});
