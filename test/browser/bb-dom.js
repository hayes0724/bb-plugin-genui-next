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
  timelinePanel: { css: '[id="thread-detail-timeline-panel"]', in: { "thread.column": 1, "timeline.running": 1, "timeline.unread": 1 } },
  threadScroller: { css: ".thread-scrollbar", in: { "thread.column": 1 } },
  messageColumn: { css: "[data-message-column]", in: { "message.prose": "some" } },
  readingColumn: { css: ".thread-scrollbar > div > .mx-auto", in: { "thread.column": 1 } },
  footerColumn: { css: "[data-scroll-footer] > .bg-background > .mx-auto", in: { "thread.column": 1 } },
  markdownParagraph: { css: "[data-markdown-preview] p", in: { "message.prose": "some" } },
  markdownPreview: { css: "[data-markdown-preview]", in: { "message.prose": "some" } },
  scrollFooter: { css: "[data-scroll-footer]", in: { "thread.column": 1 } },
  userBubble: { css: "[data-message-column] > .ml-auto > .items-end > .rounded-xl", in: { "message.prose": "some" } },
  messageActions: { css: '[data-message-column] button[aria-label="Message actions"]', in: { "message.prose": "some" } },
  selectionActions: { css: '[role="group"][aria-label="Selection actions"]', in: { "selection.pill": 1, "message.prose": 0 } },

  // The New thread page's panel. Its id is also written onto a stray element (roundtrip.js).
  newThreadPanel: { css: '[id="root-compose-main-panel"]', id: "root-compose-main-panel", in: { newThread: 1 } },

  // The timeline: its rows, the running step's shining verb and BB's step icon, the unread divider.
  timelineRow: { css: "[data-timeline-row-id]", attr: "data-timeline-row-id", in: { "timeline.running": "some", "timeline.finished": "some", "timeline.unread": "some" } },
  // The running step's verb. One per running turn: a second match (the group header) is a wrong pick.
  // A turn's folded steps, which a person opens once.
  foldedSteps: { css: '[data-timeline-row-id] button[aria-expanded="false"]', in: { "timeline.running": "some" } },
  runningVerb: { css: "[data-timeline-row-id] .animate-shine", in: { "timeline.running": 1, "timeline.finished": 0 } },
  stepIcon: { css: "[data-icon]", attr: "data-icon", in: { "timeline.running": "some" } },
  shine: { css: ".animate-shine", in: { "timeline.running": "some", "timeline.finished": 0 } },
  rowListTop: { css: '[data-timeline-row-list="top-level"]', in: { "timeline.running": "some" } },
  rowListNested: { css: '[data-timeline-row-list="nested"]', in: { "timeline.running.open": "some" } },
  rowListBundle: { css: '[data-timeline-row-list="bundle"]', in: { "timeline.finished": "some" } },
  unreadDivider: { css: '[data-timeline-window-key^="divider:"]', attr: "data-timeline-window-key", in: { "timeline.unread": 1, "timeline.running": 0 } },

  // The sidebar's thread rows: the link is an overlay, its title is in a sibling span.
  sidebarRow: { css: "a[data-sidebar-thread-id]", attr: "data-sidebar-thread-id", in: { "sidebar.threads": "some" } },
  sidebarRowOf: { css: (id) => `a[data-sidebar-thread-id="${id}"]`, sample: "thr_0001", in: { "sidebar.threads": 1 } },

  // The composer.
  composer: { css: "[data-app-composer]", in: { "composer.empty": 1, newThread: 1 } },
  composerEditor: { css: '[data-app-composer] [contenteditable="true"]', in: { "composer.empty": 1, "composer.text": 1 } },
  // Any contenteditable in the composer: the editor, and a mention chip's [contenteditable="false"].
  composerEditable: { css: "[data-app-composer] [contenteditable]", in: { "composer.empty": 1, "composer.chips": "some" } },
  // The composer's menu buttons, the send menu's among them.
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

  // Menus and dialogs, which BB renders outside the composer.
  menu: { css: '[role="menu"]', in: { "send.menu": 1, "menu.palette": 1 } },
  sendLaterItem: { css: '[role="menu"] [role="menuitem"]', text: "Send later", in: { "send.menu": 1 } },
  dialog: { css: '[role="dialog"]', in: { "dialog.sendLater": 1 } },
  followUpEditor: { css: "[data-follow-up-composer] [contenteditable]", in: { "composer.empty": 1, "composer.text": 1 } },

  // The terminal.
  // The thread's right panel: its show or hide toggle and its toolbar of tabs.
  rightPanelToggle: { css: 'button[aria-label$="right panel"]', in: { "terminal.open": 1 } },
  panelToolbar: { css: '[role="toolbar"]', in: { "terminal.open": "some" } },
  terminalCanvas: { css: ".xterm canvas", in: { "terminal.open": "some" } },

  // BB's palette menu button.
  paletteButton: { css: 'button[aria-label="Palette"]', in: { "settings.appearance": 1 } },
});
