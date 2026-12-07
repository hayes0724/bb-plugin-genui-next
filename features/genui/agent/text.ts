// Text bounds shared by the agent tools. Every answer is plain text whose
// first line is a stable code, at most TOOL_TEXT_MAX UTF-8 bytes. Server only.

/** The largest answer any agent tool gives, in UTF-8 bytes. */
export const TOOL_TEXT_MAX = 8_192;

/** The longest one search row or one diagnostic may be, in UTF-8 bytes. */
export const ROW_MAX = 512;

const ELLIPSIS = "…";
const encoder = new TextEncoder();

export const bytesOf = (text: string): number => encoder.encode(text).length;

/** `text` cut on a code point to at most `max` UTF-8 bytes, ending with an ellipsis when cut. */
export function cutBytes(text: string, max: number): string {
  if (bytesOf(text) <= max) return text;
  const room = max - bytesOf(ELLIPSIS);
  if (room < 0) return "";
  let out = "";
  let used = 0;
  for (const char of text) {
    const size = bytesOf(char);
    if (used + size > room) break;
    out += char;
    used += size;
  }
  return out + ELLIPSIS;
}

/** `text` cut to at most `max` code points, ending with an ellipsis when cut. */
export function cutChars(text: string, max: number): string {
  const chars = Array.from(text);
  return chars.length <= max ? text : `${chars.slice(0, max - 1).join("")}${ELLIPSIS}`;
}

/** Text from a pack (purpose, descriptions) on one line: whitespace runs become one space. */
export const oneLine = (text: string): string => text.replace(/\s+/gu, " ").trim();

/** A name as given by the caller, quoted unless it is a plain name, so it cannot break a line. */
export const shown = (name: string): string => (/^[A-Za-z0-9_./@-]+$/.test(name) ? name : JSON.stringify(name));

/** A tool's answer: the text, and whether it is a refusal (`isError`). */
export interface ToolAnswer {
  text: string;
  refused: boolean;
}

export const answer = (text: string): ToolAnswer => ({ text, refused: false });
export const refusal = (text: string): ToolAnswer => ({ text: `refused: ${text}`, refused: true });

/**
 * Lines added while they fit in `budget` bytes (newlines counted), whole
 * lines only. Returns the lines taken and how many did not fit.
 */
export function fitLines(lines: readonly string[], budget: number): { taken: string[]; left: number } {
  const taken: string[] = [];
  let used = 0;
  for (const line of lines) {
    const size = bytesOf(line) + 1;
    if (used + size > budget) break;
    taken.push(line);
    used += size;
  }
  return { taken, left: lines.length - taken.length };
}
