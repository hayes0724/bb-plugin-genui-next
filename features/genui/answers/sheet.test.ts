// The answer sheet's block in a draft: staging a pick writes one block at the
// end of the draft, switching and withdrawing rewrite that block in place,
// and anything the person wrote, mentions included, comes back unchanged.
import { describe, expect, it } from "vitest";
import { EMPTY_SHEET, findBlock, isStaged, stage, type Draft, type Mention, type Sheet, type Slot } from "./sheet";

/** A pick from the fence's button `source`; by default each answer text is its own button. */
const slot = (fenceKey: string, text: string, code = "c1", source = `b:${text}`): Slot => ({ fenceKey, code, source, text });
const mention = (from: number, to: number, label = "@x"): Mention => ({ from, to, label, kind: "project", projectId: "p" });
const draft = (text: string, mentions: Mention[] = []): Draft => ({ text, mentions });
const pick = (s: Slot) => ({ kind: "pick", slot: s }) as const;

/** Applies a sequence of changes, as successive replaces would. */
function run(start: Draft, ...changes: Array<ReturnType<typeof pick>>): { draft: Draft; sheet: Sheet } {
  let d = start;
  let sheet = EMPTY_SHEET;
  for (const change of changes) {
    const next = stage(d, sheet, change);
    d = next.draft;
    sheet = next.sheet;
  }
  return { draft: d, sheet };
}

describe("stage: a first pick", () => {
  it.each([
    ["an empty draft", "", "Yes"],
    ["text with no newline", "Hello", "Hello\n\nYes"],
    ["text ending in a newline", "Hello\n", "Hello\n\nYes"],
    ["text ending in a blank line", "Hello\n\n", "Hello\n\nYes"],
    ["only whitespace", "   ", "   \n\nYes"],
  ])("goes after %s, on its own paragraph", (_, text, expected) => {
    const result = stage(draft(text), EMPTY_SHEET, pick(slot("f1", "Yes")));
    expect(result.draft.text).toBe(expected);
    expect(result.sheet.block).toBe("Yes");
    expect(result.sheet.slots).toEqual([slot("f1", "Yes")]);
    expect(result.withdrawn).toEqual([]);
  });

  it("keeps every mention where it was", () => {
    const mentions = [mention(0, 5), mention(6, 11)];
    const result = stage(draft("@proj @file please", mentions), EMPTY_SHEET, pick(slot("f1", "Yes")));
    expect(result.draft.mentions).toEqual(mentions);
    expect(result.draft.text).toBe("@proj @file please\n\nYes");
  });

  it("never names attachments, so BB keeps them", () => {
    const result = stage({ text: "Hi", mentions: [], attachments: [{ path: "/a" }] } as Draft, EMPTY_SHEET, pick(slot("f1", "Yes")));
    expect("attachments" in result.draft).toBe(false);
  });
});

describe("stage: switch and withdraw", () => {
  it("switches a fence's pick in place", () => {
    const { draft: d, sheet } = run(draft("Hello"), pick(slot("f1", "Yes")), pick(slot("f1", "No")));
    expect(d.text).toBe("Hello\n\nNo");
    expect(sheet.slots).toEqual([slot("f1", "No")]);
  });

  it("moves the pick between two buttons with the same answer, without touching the draft", () => {
    const { draft: d, sheet } = run(draft("Hello"), pick(slot("f1", "Yes", "c1", "a")), pick(slot("f1", "Yes", "c1", "b")));
    expect(d.text).toBe("Hello\n\nYes");
    expect(sheet.slots).toEqual([slot("f1", "Yes", "c1", "b")]);
  });

  it("takes a button's new answer when its computed text changed since the pick", () => {
    const { draft: d, sheet } = run(draft("Hello"), pick(slot("f1", "Level 2", "c1", "a")), pick(slot("f1", "Level 3", "c1", "a")));
    expect(d.text).toBe("Hello\n\nLevel 3");
    expect(sheet.slots).toEqual([slot("f1", "Level 3", "c1", "a")]);
  });

  it("withdraws a pick picked again, and takes out the blank line it added", () => {
    const { draft: d, sheet } = run(draft("Hello"), pick(slot("f1", "Yes")), pick(slot("f1", "Yes")));
    expect(d.text).toBe("Hello");
    expect(sheet).toEqual(EMPTY_SHEET);
  });

  it("leaves a blank line the person wrote when it withdraws", () => {
    const { draft: d } = run(draft("Hello\n\n"), pick(slot("f1", "Yes")), pick(slot("f1", "Yes")));
    expect(d.text).toBe("Hello\n\n");
  });

  it("withdraws to an empty draft from an empty draft", () => {
    expect(run(draft(""), pick(slot("f1", "Yes")), pick(slot("f1", "Yes"))).draft.text).toBe("");
  });

  it("puts two fences' picks in one block, in pick order, and keeps a slot's place when it switches", () => {
    const { draft: d, sheet } = run(draft("Hi"), pick(slot("f1", "A")), pick(slot("f2", "B")), pick(slot("f1", "C")));
    expect(d.text).toBe("Hi\n\nC\nB");
    expect(sheet.slots.map((s) => s.fenceKey)).toEqual(["f1", "f2"]);
  });

  it("withdraws one fence's pick and keeps the other's", () => {
    const { draft: d } = run(draft("Hi"), pick(slot("f1", "A")), pick(slot("f2", "B")), pick(slot("f1", "A")));
    expect(d.text).toBe("Hi\n\nB");
  });

  it("treats a pick under a new code as a switch of the same fence", () => {
    const { draft: d, sheet } = run(draft(""), pick(slot("f1", "A", "c1")), pick(slot("f1", "A", "c2")));
    expect(d.text).toBe("A");
    expect(sheet.slots).toEqual([slot("f1", "A", "c2")]);
  });

  it("shifts mentions after the block, and keeps those before", () => {
    const start = stage(draft("@a hi", [mention(0, 2)]), EMPTY_SHEET, pick(slot("f1", "Yes")));
    // The person adds a mention after our block.
    const typed = draft(`${start.draft.text}\n@b`, [mention(0, 2), mention(start.draft.text.length + 1, start.draft.text.length + 3, "@b")]);
    const result = stage(typed, start.sheet, pick(slot("f1", "Absolutely")));
    expect(result.draft.text).toBe("@a hi\n\nAbsolutely\n@b");
    expect(result.draft.mentions).toEqual([mention(0, 2), mention(18, 20, "@b")]);
    expect(result.draft.text.slice(18, 20)).toBe("@b");
  });
});

describe("stage: the person edits around or inside the block", () => {
  it("finds the block after text typed before and after it", () => {
    const first = stage(draft("Hi"), EMPTY_SHEET, pick(slot("f1", "Yes")));
    const edited = draft(`Oh, ${first.draft.text}\nthanks`);
    const result = stage(edited, first.sheet, pick(slot("f1", "No")));
    expect(result.draft.text).toBe("Oh, Hi\n\nNo\nthanks");
    expect(result.withdrawn).toEqual([]);
  });

  it("gives up an edited block: the person's text stays, earlier picks are withdrawn, and the new pick is appended", () => {
    const first = run(draft("Hi"), pick(slot("f1", "Yes")), pick(slot("f2", "Blue")));
    const edited = draft(first.draft.text.replace("Yes", "Yes, but later"));
    const result = stage(edited, first.sheet, pick(slot("f2", "Red")));
    expect(result.draft.text).toBe("Hi\n\nYes, but later\nBlue\n\nRed");
    expect(result.withdrawn.map((s) => s.fenceKey)).toEqual(["f1", "f2"]);
    expect(result.sheet.slots).toEqual([slot("f2", "Red")]);
  });

  it("gives up a block the person deleted, and a withdrawal then changes nothing", () => {
    const first = stage(draft("Hi"), EMPTY_SHEET, pick(slot("f1", "Yes")));
    const result = stage(draft("Hi"), first.sheet, pick(slot("f1", "Yes")));
    expect(result.draft.text).toBe("Hi");
    expect(result.sheet).toEqual(EMPTY_SHEET);
  });

  it("does not take a mention inside the block's range as the block", () => {
    const first = stage(draft("Hi"), EMPTY_SHEET, pick(slot("f1", "Yes")));
    const withPill = draft(first.draft.text, [mention(4, 7, "Yes")]);
    expect(findBlock(withPill, first.sheet.block!)).toBeNull();
  });

  it("matches only our trailing copy when the person's own text holds the same words", () => {
    const first = stage(draft("Yes\nI said Yes"), EMPTY_SHEET, pick(slot("f1", "Yes")));
    const result = stage(first.draft, first.sheet, pick(slot("f1", "No")));
    expect(result.draft.text).toBe("Yes\nI said Yes\n\nNo");
  });

  it("does not take a match inside a longer line as the block", () => {
    const first = stage(draft(""), EMPTY_SHEET, pick(slot("f1", "Yes")));
    expect(findBlock(draft("Yesterday"), first.sheet.block!)).toBeNull();
    expect(findBlock(draft("Oh Yes"), first.sheet.block!)).toBeNull();
  });
});

describe("isStaged", () => {
  it("is true only for the slot's fence and code", () => {
    const sheet = run(draft(""), pick(slot("f1", "A", "c1"))).sheet;
    expect(isStaged(sheet, "f1", "c1", "A")).toBe(true);
    expect(isStaged(sheet, "f1", "c2", "A")).toBe(false);
    expect(isStaged(sheet, "f2", "c1", "A")).toBe(false);
    expect(isStaged(sheet, "f1", "c1", "B")).toBe(false);
  });
});

/** mulberry32: a small seeded generator. */
function rng(seed: number) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

describe("stage: text and mentions outside the block come back unchanged (I2)", () => {
  const WORDS = ["Hi", "@p", "\n", "\n\n", " ", "Yes", "No", "é", "🙂", "Set the level to 40"];
  it.each(Array.from({ length: 200 }, (_, i) => i + 1))("seed %i", (seed) => {
    const r = rng(seed);
    const one = () => WORDS[Math.floor(r() * WORDS.length)]!;
    let before = "";
    const mentions: Mention[] = [];
    for (let i = Math.floor(r() * 6); i > 0; i--) {
      const word = one();
      if (word === "@p") mentions.push(mention(before.length, before.length + 2, "@p"));
      before += word;
    }
    let state = { draft: draft(before, mentions), sheet: EMPTY_SHEET };
    const answers = ["Yes", "No", "Set the level to 40", "🙂 ok"];
    for (let step = 0; step < 6; step++) {
      const s = slot(`f${Math.floor(r() * 3)}`, answers[Math.floor(r() * answers.length)]!);
      const next = stage(state.draft, state.sheet, pick(s));
      // The person's text is a prefix of the result, and their mentions are unchanged.
      expect(next.draft.text.startsWith(before), `seed ${seed} step ${step}`).toBe(true);
      expect(next.draft.mentions).toEqual(mentions);
      // The block is where the sheet says, or gone with an empty sheet.
      if (next.sheet.block === null) expect(next.draft.text).toBe(before);
      else expect(findBlock(next.draft, next.sheet.block)).not.toBeNull();
      state = next;
    }
  });
});
