import { describe, expect, it } from "vitest";
import { bytesOf, cutBytes, cutChars, fitLines, oneLine, shown } from "./text";

describe("the agent tools' text bounds", () => {
  it("cuts on a code point, within the byte bound, with an ellipsis", () => {
    expect(cutBytes("abc", 3)).toBe("abc");
    expect(cutBytes("abcd", 3)).toBe("…");
    expect(cutBytes("abcdef", 5)).toBe("ab…");
    const cut = cutBytes("é".repeat(10), 8);
    expect(bytesOf(cut)).toBeLessThanOrEqual(8);
    expect(cut).toBe("éé…");
    expect(cutBytes("😀😀😀", 9)).toBe("😀…");
    expect(cutBytes("abcd", 2)).toBe("");
  });

  it("cuts to a number of code points", () => {
    expect(cutChars("abc", 3)).toBe("abc");
    expect(cutChars("abcd", 3)).toBe("ab…");
    expect(cutChars("😀😀😀😀", 3)).toBe("😀😀…");
  });

  it("keeps pack text and caller names on one line", () => {
    expect(oneLine(" a\n\tb c  d ")).toBe("a b c d");
    expect(shown("CoreCardV1")).toBe("CoreCardV1");
    expect(shown("core/card@1")).toBe("core/card@1");
    expect(shown("x\nrefused: y")).toBe('"x\\nrefused: y"');
  });

  it("fits whole lines, counting each newline", () => {
    expect(fitLines(["ab", "cd", "ef"], 6)).toEqual({ taken: ["ab", "cd"], left: 1 });
    expect(fitLines(["ab", "cd", "ef"], 9)).toEqual({ taken: ["ab", "cd", "ef"], left: 0 });
    expect(fitLines(["abcdef"], 6)).toEqual({ taken: [], left: 1 });
  });
});
