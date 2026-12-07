// A string prop's value past its bound is cut at the bound, never refused,
// and never between the two halves of a surrogate pair.
import { describe, expect, it } from "vitest";
import { cutText } from "./prop-types";

describe("cutText", () => {
  it("leaves text within the bound alone", () => {
    expect(cutText("x".repeat(500), 500)).toBe("x".repeat(500));
    expect(cutText("", 500)).toBe("");
  });

  it("cuts text past the bound at the bound", () => {
    expect(cutText("x".repeat(501), 500)).toBe("x".repeat(500));
  });

  it("keeps an astral character that ends exactly at the bound", () => {
    const text = `${"x".repeat(498)}🙂`;
    expect(text.length).toBe(500);
    expect(cutText(`${text}tail`, 500)).toBe(text);
  });

  it("drops an astral character the bound would split", () => {
    expect(cutText(`${"x".repeat(499)}🙂`, 500)).toBe("x".repeat(499));
    expect(cutText(`${"x".repeat(499)}🙂more`, 500)).toBe("x".repeat(499));
  });
});
