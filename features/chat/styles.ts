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
`;
