// The chat stylesheet, injected by ./markers.ts while the feature is on.
// Every rule is gated on its part's token in the root attribute, reads colours
// only from BB's theme variables, and runs any motion only under
// `prefers-reduced-motion: no-preference`; ./styles.test.ts checks all three.

/**
 * The running-step loaders, from Beautiful UI's pixel loaders: a 3x3 grid of
 * 4px pixels 1px apart, each a background layer whose strength is an animated
 * custom property. `cells` lists the nine pixels row by row, each a property
 * name or a fixed strength.
 */
const PIXEL_STEPS = ["a", "b", "c", "d"].map((step) => `--gnx-chat-px-${step}`);
const ORBIT_STEPS = [0, 1, 2, 3, 4, 5, 6, 7].map((step) => `--gnx-chat-orb-${step}`);
const strength = (cell: string) => (cell.startsWith("--") ? `calc(var(${cell}) * 100%)` : cell);
function pixels(cells: string[], round: boolean): string {
  return cells
    .map((cell, index) => {
      const ink = `color-mix(in oklch, currentColor ${strength(cell)}, transparent)`;
      const paint = round ? `radial-gradient(closest-side, ${ink} 90%, transparent)` : `linear-gradient(${ink} 0 0)`;
      return `    ${paint} ${(index % 3) * 5}px ${Math.floor(index / 3) * 5}px / 4px 4px no-repeat`;
    })
    .join(",\n");
}
/** Drive and dots sweep a diagonal; orbit walks one lit pixel round the edge, the centre dim. */
const [A, B, C, D] = PIXEL_STEPS as [string, string, string, string];
const SWEEP = [B, C, D, A, B, C, B, C, D];
const ORBIT = [0, 1, 2, 7, "7%", 3, 6, 5, 4].map((cell) => (typeof cell === "number" ? ORBIT_STEPS[cell]! : cell));
const LOADER = ':root[data-gnx-chat~="loader"]';
const pulse = (name: string) => `@keyframes gnx-chat-${name.slice("--gnx-chat-".length)} { 0%, 62%, 100% { ${name}: 0.15; } 18%, 42% { ${name}: 1; } }`;
/**
 * The period, in ms, of each animation the restyle runs while a step runs. All
 * loaders and bands of one period move on one phase, from the document
 * timeline's zero: ./markers.ts gives a running step's icon holder one custom
 * property per period (phaseProperty), set when the loader mark goes on, and
 * each animation's delay adds it. The verb sits inside the holder and
 * inherits it. Nothing reads the animations.
 */
export const LOADER_PERIODS = { pixels: 650, orbit: 950, shimmer: 1400 } as const;
/** The period of a loader choice's animations; null for BB's own icon, which runs none. Drive and dots share theirs. */
export function loaderPeriod(choice: string): number | null {
  if (choice === "drive" || choice === "dots") return LOADER_PERIODS.pixels;
  if (choice === "orbit") return LOADER_PERIODS.orbit;
  return null;
}
/** The custom property holding the phase for animations of `period` ms: a negative delay. */
export const phaseProperty = (period: number) => `--gnx-chat-phase-${period}`;
const phased = (period: number, offset: number) => `calc(var(${phaseProperty(period)}, 0ms) + ${offset}ms)`;
const animations = (steps: string[], period: number, gap: number) =>
  steps.map((name, index) => `gnx-chat-${name.slice("--gnx-chat-".length)} ${period}ms ease-in-out ${phased(period, index * gap)} infinite`).join(",\n    ");

export const CHAT_CSS = `
/* GenUI Next chat parts. The look of each part is ported from Beautiful UI
   (MIT, github.com/slev12397/beautiful-ui, commit 44a274e) onto BB's theme
   variables; its notice is in features/chat/LICENSE-beautiful-ui. */

/* promptBar, from components/primitives/PromptBar.tsx (the composer's card
   shadow, and its edge stepping up to the stronger line while it holds
   focus): BB's lift keeps its upward shadow and gains BB's smallest ledge
   below, the edge takes BB's input line while focus is inside, and the empty
   prompt's hint is drawn at full strength. */
:root[data-gnx-chat~="promptBar"] [data-gnx-chat-prompt] {
  background-color: var(--card);
  border-top-color: var(--border);
  border-right-color: var(--border);
  border-bottom-color: var(--border);
  border-left-color: var(--border);
  box-shadow: var(--shadow-lift), var(--shadow-xs);
}
:root[data-gnx-chat~="promptBar"] [data-gnx-chat-prompt]:focus-within {
  border-top-color: var(--input);
  border-right-color: var(--input);
  border-bottom-color: var(--input);
  border-left-color: var(--input);
}
/* The empty prompt's hint: BB paints its subtle foreground at 70% opacity,
   below 4.5:1 on the card; at full opacity it clears it in both modes. */
:root[data-gnx-chat~="promptBar"] [data-gnx-chat-prompt] .ProseMirror p.is-editor-empty:first-child::before,
:root[data-gnx-chat~="promptBar"] [data-gnx-chat-prompt] textarea::placeholder {
  color: var(--subtle-foreground);
  opacity: 1;
}
@media (prefers-reduced-motion: no-preference) {
  :root[data-gnx-chat~="promptBar"] [data-gnx-chat-prompt] {
    transition: border-color 150ms ease-out;
  }
}

/* mergedBanners, from components/primitives/ApprovalCard.tsx (the card's
   radius, surface and hairline ring): the stacked banners share one card,
   with a hairline between them. Each banner drops its own edge, and the
   margin BB puts below an approval card, which would show inside the card. */
:root[data-gnx-chat~="mergedBanners"] [data-gnx-chat-banners] {
  gap: 0;
  overflow: hidden;
  border-radius: calc(var(--radius) + 2px);
  background-color: var(--card);
  box-shadow: 0 0 0 1px var(--border);
}
:root[data-gnx-chat~="mergedBanners"] [data-gnx-chat-banners] > section {
  margin: 0;
  border-width: 0;
  border-radius: 0;
}
:root[data-gnx-chat~="mergedBanners"] [data-gnx-chat-banners] > section + section {
  border-top-width: 1px;
  border-top-style: solid;
  border-top-color: var(--border);
}

/* approvalCard, from components/primitives/ApprovalCard.tsx (a card surface
   with a hairline ring and a small shadow, no outline): an approval, question
   or plan-review card leaves BB's recessed fill for the card surface. Inside
   the merged card it is one more banner, so the ring and corner are the
   merged card's. A focused button gets a 2px ring in BB's focus colour. */
:root[data-gnx-chat~="approvalCard"] [data-gnx-chat-approval] {
  border-color: transparent;
  border-radius: calc(var(--radius) + 2px);
  background-color: var(--card);
  box-shadow: 0 0 0 1px var(--border), var(--shadow-xs);
}
:root[data-gnx-chat~="approvalCard"][data-gnx-chat~="mergedBanners"] [data-gnx-chat-banners] > [data-gnx-chat-approval] {
  box-shadow: none;
}
:root[data-gnx-chat~="approvalCard"] [data-gnx-chat-approval] button:focus-visible {
  outline-width: 2px;
  outline-style: solid;
  outline-color: var(--ring);
  outline-offset: 1px;
}

/* userBubbles, from components/primitives/ChatComposer.tsx (the user bubble:
   a soft filled block, no outline, snug padding): BB's bubble keeps its
   corner and text, drops its seam for a filled surface and sits snugger. */
:root[data-gnx-chat~="userBubbles"] [data-gnx-chat-user] {
  border-color: transparent;
  background-color: var(--secondary);
  padding: 0.5rem 0.875rem;
}

/* codeChips, from components/atoms/Chip.tsx: Beautiful UI's hairline edge,
   drawn inside BB's own chip so its fill, corner, baseline and line pitch
   stay as BB draws them. */
:root[data-gnx-chat~="codeChips"] [data-gnx-chat-code] {
  box-shadow: inset 0 0 0 1px var(--border);
}

/* messageActions, from components/primitives/StreamingText.tsx (the reply's
   action row: small square buttons with a rounded hover fill): BB's buttons
   keep their size, icons and reveal on hover or focus, and gain a rounded
   hover fill and a 2px focus ring in BB's focus colour. The row clips its
   overflow with no clearance, so the ring is drawn inside the button. */
:root[data-gnx-chat~="messageActions"] [data-gnx-chat-actions] > button {
  border-radius: calc(var(--radius) - 2px);
}
:root[data-gnx-chat~="messageActions"] [data-gnx-chat-actions] > button:hover {
  background-color: var(--state-hover);
}
:root[data-gnx-chat~="messageActions"] [data-gnx-chat-actions] > button:focus-visible {
  outline-width: 2px;
  outline-style: solid;
  outline-color: var(--ring);
  outline-offset: -2px;
}

/* selectionPill, from components/primitives/SelectionActions.tsx (a full
   pill on the surface with a hairline ring and an overlay shadow, round
   buttons): BB's selection menu keeps its actions and placement. */
:root[data-gnx-chat~="selectionPill"] [data-gnx-chat-selection] {
  border-color: transparent;
  border-radius: 9999px;
  padding: 0.25rem;
  background-color: var(--popover);
  box-shadow: 0 0 0 1px var(--border), var(--shadow-md);
}
:root[data-gnx-chat~="selectionPill"] [data-gnx-chat-selection] button {
  border-radius: 9999px;
  padding: 0.25rem 0.625rem;
}
:root[data-gnx-chat~="selectionPill"] [data-gnx-chat-selection] button:focus-visible {
  outline-width: 2px;
  outline-style: solid;
  outline-color: var(--ring);
  outline-offset: 1px;
}

/* workRows, from components/primitives/ToolChips.tsx (a tool call is a 28px
   row with a little inner room and a rounded hover fill): each step's header
   is a 28px row. A step BB draws flush (every step but a summary, which has
   BB's own 8px) gets 3px of room on each side, so its hover fill does not
   touch its icon; every such step, nested ones included, starts at the same
   inset. A step that opens (a button) gets the
   hover fill and a 2px focus ring in BB's focus colour, drawn inside its edge
   because a delegated agent's steps sit in a scroll box that clips. A file
   read is a line, not a button, and gets neither. */
:root[data-gnx-chat~="workRows"] [data-gnx-chat-step] {
  min-height: 1.75rem;
  border-radius: calc(var(--radius) - 2px);
}
:root[data-gnx-chat~="workRows"] [data-gnx-chat-step]:not([data-gnx-chat-step="summary"]) {
  padding-left: 0.1875rem;
  padding-right: 0.1875rem;
}
:root[data-gnx-chat~="workRows"] button[data-gnx-chat-step]:hover {
  background-color: var(--state-hover);
}
:root[data-gnx-chat~="workRows"] button[data-gnx-chat-step]:focus-visible {
  outline-width: 2px;
  outline-style: solid;
  outline-color: var(--ring);
  outline-offset: -2px;
}

/* treeLines, from components/primitives/ToolChips.tsx and TaskRows.tsx (the
   steps under a tool call hang off a 1px line): a summary's steps hang off a
   1px line in BB's own tree-line colour, 6px in from where the summary's
   text starts, as BB draws a delegated agent's line 6px in from the agent's
   text, and the steps sit 6px past the line. The line is an inset shadow,
   so it takes no room. A delegated agent's steps keep BB's line alone. */
:root[data-gnx-chat~="treeLines"] [data-gnx-chat-tree] {
  margin-left: 0.375rem;
  padding-left: 0.375rem;
  box-shadow: inset 1px 0 0 var(--border-seam);
}

/* workRows, monoLabels and toolChips: a finished step stays readable. BB
   dims a finished step's header (its content to 40%, a line step's whole box,
   and the detail in it to 70% more); a part that restyles the header shows
   it at full strength in BB's own text colours instead: the summary in its
   subtle text, the verb in its muted text, the detail in its foreground (a
   description's in its muted text). A running step keeps BB's shimmer and
   its elapsed time to tell it apart. Connectors alone leave the header as BB
   draws it. */
:root[data-gnx-chat~="workRows"] [data-gnx-chat-dim],
:root[data-gnx-chat~="workRows"] [data-gnx-chat-label],
:root[data-gnx-chat~="monoLabels"] [data-gnx-chat-dim],
:root[data-gnx-chat~="monoLabels"] [data-gnx-chat-label],
:root[data-gnx-chat~="toolChips"] [data-gnx-chat-dim],
:root[data-gnx-chat~="toolChips"] [data-gnx-chat-label] {
  opacity: 1;
}

/* monoLabels, from components/primitives/ToolChips.tsx (a chip that holds
   code is set in the mono face): a step's label is set in the theme's code
   font when it is a literal, a little smaller so it sits with the verb: a
   command, a file, a tool's name, a link. The markers read that from BB's
   icon for the step, not from its words; a description BB words itself
   ("Listed files in features", "Searched for x"), an agent's task and
   anything unclear stay in the text font. A chip's own size, below, wins. */
:root[data-gnx-chat~="monoLabels"] [data-gnx-chat-label="code"] {
  font-family: var(--font-mono);
  font-size: 0.8125rem;
}

/* toolChips, from components/primitives/ToolChips.tsx (the tool call's
   arguments as small chips: a rounded field with a hairline ring, in the
   secondary ink): a step's label sits on a chip, filled (surface) or ring
   only (outline), at full strength in BB's muted text inside BB's dimmed
   step, on BB's line height so the row keeps its height. Plain is BB's own
   text: the part does not show. */
:root[data-gnx-chat~="toolChips"][data-gnx-chat-tool-chips="surface"] [data-gnx-chat-label],
:root[data-gnx-chat~="toolChips"][data-gnx-chat-tool-chips="outline"] [data-gnx-chat-label] {
  border-radius: calc(var(--radius) - 4px);
  padding-left: 0.375rem;
  padding-right: 0.375rem;
  font-size: 0.71875rem;
  line-height: 1.25rem;
  color: var(--muted-foreground);
  opacity: 1;
  box-shadow: inset 0 0 0 1px var(--border);
}
:root[data-gnx-chat~="toolChips"][data-gnx-chat-tool-chips="surface"] [data-gnx-chat-label] {
  background-color: var(--muted);
}

/* loader, from Beautiful UI's pixel loaders (drive, dots and orbit): while a
   step runs, a 14px grid of 4px pixels takes the place of its icon, in the
   icon's own colour. Drive sweeps square pixels across a diagonal, dots does
   the same with round ones, and orbit walks one pixel round a ring. The rules
   outside the motion query hold a still frame, a lit diagonal, which is what
   reduced motion shows. BB's icon is the part off. */
${[...PIXEL_STEPS, ...ORBIT_STEPS].map((name) => `@property ${name} { syntax: "<number>"; inherits: false; initial-value: 0.15; }`).join("\n")}
${[...PIXEL_STEPS, ...ORBIT_STEPS].map(pulse).join("\n")}
${LOADER} [data-gnx-chat-icon] > [data-icon] {
  display: none;
}
${LOADER} [data-gnx-chat-icon]::before {
  ${A}: 1;
  ${B}: 0.6;
  ${C}: 0.35;
  ${D}: 0.15;
  ${ORBIT_STEPS[0]}: 1;
  ${ORBIT_STEPS[1]}: 0.55;
  ${ORBIT_STEPS[7]}: 0.35;
  content: "";
  flex-shrink: 0;
  width: 14px;
  height: 14px;
}
${LOADER}[data-gnx-chat-loader="drive"] [data-gnx-chat-icon]::before {
  background:
${pixels(SWEEP, false)};
}
${LOADER}[data-gnx-chat-loader="dots"] [data-gnx-chat-icon]::before {
  background:
${pixels(SWEEP, true)};
}
${LOADER}[data-gnx-chat-loader="orbit"] [data-gnx-chat-icon]::before {
  background:
${pixels(ORBIT, false)};
}
@media (prefers-reduced-motion: no-preference) {
  ${LOADER}[data-gnx-chat-loader="drive"] [data-gnx-chat-icon]::before,
  ${LOADER}[data-gnx-chat-loader="dots"] [data-gnx-chat-icon]::before {
    animation:
    ${animations(PIXEL_STEPS, LOADER_PERIODS.pixels, 90)};
  }
  ${LOADER}[data-gnx-chat-loader="orbit"] [data-gnx-chat-icon]::before {
    animation:
    ${animations(ORBIT_STEPS, LOADER_PERIODS.orbit, 110)};
  }
}

/* shimmer, from Beautiful UI's shimmering label: a running step's verb
   carries a band of light, brighter and quicker than BB's. BB shines the verb
   with a mask over the whole box, so a background under that mask would paint
   a pill: the mask goes and the band is clipped to the letters. With reduced
   motion BB's own still verb stays. */
@keyframes gnx-chat-shimmer { from { background-position: 150% 0; } to { background-position: -50% 0; } }
@media (prefers-reduced-motion: no-preference) {
  :root[data-gnx-chat~="shimmer"] [data-gnx-chat-shine] {
    -webkit-mask-image: none;
    mask-image: none;
    background-image: linear-gradient(90deg, var(--muted-foreground) 35%, var(--foreground) 50%, var(--muted-foreground) 65%);
    background-size: 200% 100%;
    -webkit-background-clip: text;
    background-clip: text;
    -webkit-text-fill-color: transparent;
    color: transparent;
    animation: gnx-chat-shimmer ${LOADER_PERIODS.shimmer}ms linear ${phased(LOADER_PERIODS.shimmer, 0)} infinite;
  }
}

/* unreadMarker, from Beautiful UI's unread row: when the first new item is a
   step, "New" follows its label in BB's own unread colour and BB's divider
   line above it folds away. The divider keeps its place in the accessibility
   tree, so "New" is not read twice. "New" sits inside the step's header, after
   the span holding its icon and title, which shrinks first: a long label
   truncates as BB truncates it, and "New" and the chevron keep their room. The
   button keeps its full width, hover and focus, and "New" sits outside the
   span BB fades a finished step's content with. A message keeps BB's
   divider. */
:root[data-gnx-chat~="unreadMarker"] [data-gnx-chat-unread] {
  height: 0;
  margin-bottom: -8px;
  overflow: hidden;
}
:root[data-gnx-chat~="unreadMarker"] [data-gnx-chat-unread-step] {
  display: flex;
  align-items: center;
  gap: 0.375rem;
}
:root[data-gnx-chat~="unreadMarker"] [data-gnx-chat-unread-step]::after {
  content: "New" / "";
  flex: none;
  color: var(--timeline-accent);
  font-size: 0.75rem;
  font-weight: 500;
  line-height: 1.25rem;
}
`;
