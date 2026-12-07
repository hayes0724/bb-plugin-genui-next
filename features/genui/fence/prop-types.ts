// Bounds on a prop's text as packs declare them (schema.ts): a computed
// string past its bound is cut, never refused. The zod schemas of prop and
// payload types are in vocabulary.ts.

/**
 * A string value cut to `maxLength` UTF-16 code units, never between the two
 * halves of a surrogate pair. A computed string past its prop's bound is cut
 * this way, never refused, since it moves with the card's state.
 */
export function cutText(text: string, maxLength: number): string {
  if (text.length <= maxLength) return text;
  const last = text.charCodeAt(maxLength - 1);
  const end = last >= 0xd800 && last <= 0xdbff ? maxLength - 1 : maxLength;
  return text.slice(0, end);
}
