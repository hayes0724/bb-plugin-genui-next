// Test-only: chat work rows as BB 0.51 renders them, for the marker tests
// (./work.test.ts) and the surface table (./settings.fixture.ts). Plain
// markup: no SDK, host or stylesheet, so a unit test can use it.

/**
 * One turn's work as BB 0.51 renders it (seen in a running BB), expanded: a
 * summary row whose body holds a command, a file read, a delegated agent
 * (expanded, holding its own command inside BB's tree line) and a command
 * still running. A step's header is a button in `.group/timeline-row`, except
 * a file read's, which is not interactive; its title holds the verb, then the
 * detail (the command, file or name), then, while running, the elapsed time.
 * Before the title sits BB's icon for the step (`data-icon`: Terminal for a
 * command, FileText for a file read, Folder for a listing). Inside the agent,
 * BB words a command it understands: "Listed files in features" (Folder),
 * "Read styles.ts" (FileText).
 */
export const WORK_IDS = {
  summary: "thr_w:t1:work-summary:thr_w:command:c1",
  c1: "thr_w:command:c1",
  read: "thr_w:file-read:r1",
  task: "thr_w:delegation:task",
  childSummary: "thr_w:t1:work-summary:thr_w:delegation:task:child:thr_w:command:k1",
  k1: "thr_w:delegation:task:child:thr_w:command:k1",
  k2: "thr_w:delegation:task:child:thr_w:command:k2",
  c2: "thr_w:command:c2",
} as const;

interface StepOptions {
  icon?: string;
  body?: string;
  running?: boolean;
  open?: boolean;
}

/** A step's title: the verb, the detail and, while running, the elapsed time. */
function title(verb: string, detail: string | null, running: boolean): string {
  const verbClass = `shrink-0 whitespace-pre text-muted-foreground${running ? " animate-shine" : ""}`;
  const parts =
    detail === null
      ? `<span class="min-w-0 truncate whitespace-pre text-subtle-foreground">${verb}</span>`
      : `<span class="${verbClass}">${verb}</span><span class="min-w-0 truncate whitespace-pre font-medium text-foreground opacity-70">${detail}</span>${running ? '<span class="shrink-0 whitespace-pre text-muted-foreground tabular-nums">17s</span>' : ""}`;
  return `<span title="${detail === null ? verb : `${verb} ${detail}`}" class="min-w-0 max-w-full text-sm leading-5 inline-flex items-baseline gap-1 overflow-hidden whitespace-nowrap">${parts}</span>`;
}

/** BB's icon: an svg naming its glyph (seen in a running BB). */
const iconMarkup = (icon: string) => `<svg data-icon="${icon}" data-icon-root="" class="bb-icon-stroke size-3.5 shrink-0 text-muted-foreground" aria-hidden="true"></svg>`;

/** A step with a header button and a collapsible body. */
export function workStep(id: string, verb: string, detail: string | null, { icon, body = "", running = false, open = body !== "" }: StepOptions = {}): string {
  const dim = running ? "" : " opacity-40";
  return `<div data-timeline-row-id="${id}"><div class="rounded-md text-muted-foreground w-full">
    <div class="group/timeline-row"><button type="button" aria-expanded="${open}" class="items-center gap-1 overflow-hidden text-left text-sm text-foreground cursor-pointer ${detail === null ? "px-2" : "px-0"} flex w-full max-w-full justify-start py-0 leading-5"><span class="min-w-0 max-w-full"><span class="inline-flex min-w-0 max-w-full items-center gap-1.5${dim}">${icon === undefined ? "" : iconMarkup(icon)}${title(verb, detail, running)}</span></span><svg data-icon="null"></svg></button></div>
    <div aria-hidden="${!open}" class="grid"><div class="overflow-hidden"><div class="${detail === null ? "px-2" : "px-0"} pb-1 pt-0.5">${open ? body : ""}</div></div></div>
  </div></div>`;
}

/** A step with nothing to open (a file read, or a delegated agent's command): a line, no button, no body. */
export function lineStep(id: string, verb: string, detail: string, icon: string): string {
  return `<div data-timeline-row-id="${id}"><div class="w-full rounded-md text-muted-foreground opacity-40">
    <div class="items-center gap-1 overflow-hidden text-left text-sm text-muted-foreground px-0 flex w-full max-w-full justify-start py-0 leading-5"><span class="min-w-0 max-w-full"><span class="inline-flex min-w-0 max-w-full items-center gap-1.5">${iconMarkup(icon)}${title(verb, detail, false).replace("text-foreground opacity-70", "text-muted-foreground").replace("font-medium ", "")}</span></span></div>
  </div></div>`;
}

export const readStep = (id: string, file: string) => lineStep(id, "Read", file, "FileText");

/** A summary's body: BB's bundle list of steps. */
export const bundle = (steps: string) =>
  `<div data-timeline-row-list="bundle" class="flex min-w-0 flex-col gap-0"><div data-timeline-items="" class="flex w-full min-w-0 flex-col">${steps}</div></div>`;

/** A summary's body inside a delegated agent: the bundle list in a scroll box. */
export const scrollingBundle = (steps: string) =>
  `<div data-detail-scroll="summary" class="relative isolate min-w-0"><div data-detail-scroll-area="summary" class="min-w-0 overflow-y-auto overflow-x-auto max-h-[240px]"><div aria-hidden="true" class="-mb-px h-px w-full"></div><div>${bundle(steps)}</div><div aria-hidden="true" class="h-px w-full"></div></div></div>`;

/** A delegated agent's body: BB's tree line around its message column and steps. */
const delegationBody = (steps: string) =>
  `<div data-detail-scroll="delegation" class="relative my-1 pl-3 pr-2"><div data-detail-scroll-area="delegation"><div><div class="flex flex-col gap-3"><div class="flex flex-col gap-2"><div data-timeline-row-list="nested" class="flex min-w-0 flex-col gap-2"><div data-timeline-items="" class="flex w-full min-w-0 flex-col">${steps}</div></div></div></div></div></div></div>`;

/**
 * BB's unread divider, as BB 0.51 renders it: its own window item just before
 * the first unread row, a wide-tracked label in BB's unread colour and a rule.
 */
export const unreadDivider = (id: string) =>
  `<div data-timeline-window-key="divider:${id}"><div role="separator" aria-label="New messages" data-testid="thread-unread-divider" class="flex items-center gap-3 text-timeline-accent"><span class="text-xs tracking-widest uppercase">New messages</span><div class="h-px flex-1 bg-current"></div></div></div>`;

export const WORK_MARKUP = workStep(WORK_IDS.summary, "Ran 2 commands, explored 1 file, ran 1 subagent", null, {
  body: bundle(
    [
      workStep(WORK_IDS.c1, "Ran", "npm test", { icon: "Terminal" }),
      readStep(WORK_IDS.read, "README.md"),
      workStep(WORK_IDS.task, "Ran subagent:", "Check the styles", {
        icon: "UserRoundPlus",
        body: delegationBody(
          workStep(WORK_IDS.childSummary, "Explored 1 list, 1 file", null, {
            body: scrollingBundle(lineStep(WORK_IDS.k1, "Listed", "files in features", "Folder") + lineStep(WORK_IDS.k2, "Read", "styles.ts", "FileText")),
          }),
        ),
      }),
      workStep(WORK_IDS.c2, "Running", "sleep 600", { icon: "Terminal", running: true }),
    ].join(""),
  ),
});
