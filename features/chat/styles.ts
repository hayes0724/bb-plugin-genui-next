// The chat stylesheet, injected by ./markers.ts while the feature is on.
// Every rule is gated on its part's token in the root attribute, reads colours
// only from BB's theme variables, and runs any motion only under
// `prefers-reduced-motion: no-preference`; ./styles.test.ts checks all three.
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
`;
