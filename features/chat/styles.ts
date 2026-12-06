// The chat stylesheet, injected by ./markers.ts while the feature is on.
// Every rule is gated on its part's token in the root attribute, reads colours
// only from BB's theme variables, and runs any motion only under
// `prefers-reduced-motion: no-preference`; ./styles.test.ts checks all three.
export const CHAT_CSS = `
/* GenUI Next chat parts. The look of each part is ported from Beautiful UI
   (MIT, github.com/slev12397/beautiful-ui, commit 44a274e) onto BB's theme
   variables; its notice is in features/chat/LICENSE-beautiful-ui. */

/* codeChips, from components/atoms/Chip.tsx: Beautiful UI's hairline edge,
   drawn inside BB's own chip so its fill, corner, baseline and line pitch
   stay as BB draws them. */
:root[data-gnx-chat~="codeChips"] [data-gnx-chat-code] {
  box-shadow: inset 0 0 0 1px var(--border);
}
`;
