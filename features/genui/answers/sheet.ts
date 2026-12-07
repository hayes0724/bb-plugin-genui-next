// A thread's answer sheet and the one block it writes into the thread's
// draft. Pure: no SDK, no DOM, no storage. App side and tests.
//
// The sheet holds the thread's staged picks in pick order, one slot per
// fence. Its block is the slots' texts, one per line, at the end of the
// draft, after a blank line when the person's text does not already end in
// one. Staging finds the block it last wrote and rewrites it in place; when
// the block is gone or edited, the person owns that text now, every earlier
// pick is withdrawn and a new block is appended. Text and mentions outside
// the block are never changed; mentions after it shift with it.

/** A composer mention: a range in the draft text plus whatever the host needs to recreate it. */
export interface Mention {
  from: number;
  to: number;
  label: string;
  [field: string]: unknown;
}

/** The parts of a composer draft the sheet reads and writes. */
export interface Draft {
  text: string;
  mentions: readonly Mention[];
}

/** One fence's staged pick. */
export interface Slot {
  /** `${message.id}#${language}#${index}`. */
  fenceKey: string;
  /** The fence's settled code when it was picked. */
  code: string;
  /**
   * The Button picked: its statement in that code, or lang-core's `name.n`
   * for a call inside one. Two Buttons with the same answer are two sources.
   */
  source: string;
  text: string;
}

export interface Sheet {
  slots: readonly Slot[];
  /** The exact block last written, or null when nothing is staged. */
  block: string | null;
  /** What was written before the block to start its paragraph: "", "\n" or "\n\n". */
  separator: string;
}

export const EMPTY_SHEET: Sheet = Object.freeze({ slots: Object.freeze([]) as readonly Slot[], block: null, separator: "" });

/** A pick: a slot identical to the fence's staged one withdraws it; any other replaces or adds it. */
export interface PickChange {
  kind: "pick";
  slot: Slot;
}

export interface StageResult {
  /** Text and mentions only: attachments are left out, so the host keeps them. */
  draft: Draft;
  sheet: Sheet;
  /** Earlier picks dropped because the person edited or removed the block. */
  withdrawn: readonly Slot[];
}

const blockOf = (slots: readonly Slot[]): string | null => (slots.length === 0 ? null : slots.map((s) => s.text).join("\n"));

/** The separator a new paragraph at the end of `text` needs. */
function separatorFor(text: string): string {
  if (text === "" || text.endsWith("\n\n")) return "";
  return text.endsWith("\n") ? "\n" : "\n\n";
}

const overlaps = (mentions: readonly Mention[], from: number, to: number) => mentions.some((m) => m.from < to && m.to > from);

/**
 * Where the block stands in the draft: its last copy that fills whole lines
 * and holds no mention. Null when the person has edited or removed it.
 */
export function findBlock(draft: Draft, block: string): { from: number; to: number } | null {
  const { text } = draft;
  let at = text.lastIndexOf(block);
  while (at >= 0) {
    const end = at + block.length;
    const lineStart = at === 0 || text[at - 1] === "\n";
    const lineEnd = end === text.length || text[end] === "\n";
    if (lineStart && lineEnd && !overlaps(draft.mentions, at, end)) return { from: at, to: end };
    at = at === 0 ? -1 : text.lastIndexOf(block, at - 1);
  }
  return null;
}

/** Whether the sheet holds this pick for this fence and code. */
export function isStaged(sheet: Sheet, fenceKey: string, code: string, text: string): boolean {
  return sheet.slots.some((s) => s.fenceKey === fenceKey && s.code === code && s.text === text);
}

/** The slots after a pick: withdraw an identical one, else replace the fence's slot in place or append. */
/** The same Button with the same answer under the same code: picking it again withdraws it. Anything else switches. */
export const samePick = (a: Slot, b: Slot) => a.code === b.code && a.source === b.source && a.text === b.text;

function slotsAfter(slots: readonly Slot[], change: PickChange): Slot[] {
  const { slot } = change;
  const index = slots.findIndex((s) => s.fenceKey === slot.fenceKey);
  if (index < 0) return [...slots, slot];
  const current = slots[index]!;
  if (samePick(current, slot)) return slots.filter((_, i) => i !== index);
  return slots.map((s, i) => (i === index ? slot : s));
}

/**
 * Stages one change against the draft as it is now. Pure in its inputs, so
 * it can run inside the composer's functional replace.
 */
export function stage(draft: Draft, sheet: Sheet, change: PickChange): StageResult {
  const next = slotsAfter(sheet.slots, change);
  const found = sheet.block === null ? null : findBlock(draft, sheet.block);

  if (found === null) {
    // The person owns whatever is left of the old block. Keep only this change's own pick.
    const withdrawn = sheet.block === null ? [] : [...sheet.slots];
    // A pick that would have withdrawn its staged slot withdraws nothing more: the block is gone already.
    const kept = next.includes(change.slot) ? [change.slot] : [];
    const block = blockOf(kept);
    if (block === null) return { draft: { text: draft.text, mentions: draft.mentions }, sheet: EMPTY_SHEET, withdrawn };
    const separator = separatorFor(draft.text);
    return { draft: { text: `${draft.text}${separator}${block}`, mentions: draft.mentions }, sheet: { slots: kept, block, separator }, withdrawn };
  }

  const block = blockOf(next);
  let from = found.from;
  const to = found.to;
  let separator = sheet.separator;
  if (block === null) {
    // Take out the separator we wrote too, when it is still there and holds no mention.
    const sepFrom = from - sheet.separator.length;
    if (sheet.separator !== "" && draft.text.slice(sepFrom, from) === sheet.separator && !overlaps(draft.mentions, sepFrom, from)) from = sepFrom;
    separator = "";
  }
  const inserted = block ?? "";
  const delta = inserted.length - (to - from);
  const text = `${draft.text.slice(0, from)}${inserted}${draft.text.slice(to)}`;
  const mentions = draft.mentions.map((m) => (m.from >= to ? { ...m, from: m.from + delta, to: m.to + delta } : m));
  return {
    draft: { text, mentions },
    sheet: block === null ? EMPTY_SHEET : { slots: next, block, separator },
    withdrawn: [],
  };
}
