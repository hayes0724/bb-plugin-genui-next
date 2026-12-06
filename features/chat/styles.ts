// The chat stylesheet, injected by ./markers.ts while the feature is on.
// Every rule is gated on its part's token in the root attribute, reads colours
// only from BB's theme variables, and runs any motion only under
// `prefers-reduced-motion: no-preference`; ./styles.test.ts checks all three.
export const CHAT_CSS = `
/* GenUI Next chat parts. The look of each part is ported from Beautiful UI
   (MIT, github.com/slev12397/beautiful-ui, commit 44a274e) onto BB's theme
   variables; its notice is in features/chat/LICENSE-beautiful-ui. */

/* codeChips, from components/atoms/Chip.tsx (the neutral chip) with the
   hairline ring Beautiful UI puts around inline code. */
:root[data-gnx-chat~="codeChips"] [data-gnx-chat-code] {
  border-radius: calc(var(--radius) - 2px);
  background-color: var(--muted);
  box-shadow: 0 0 0 1px var(--border);
  line-height: 1;
  vertical-align: -1px;
}
`;
