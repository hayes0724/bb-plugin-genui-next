// A string prop's value past its bound is cut at the bound, never refused,
// and never between the two halves of a surrogate pair: in the text, and in
// a fence's evaluated tree, for every element's string props.
import type { ElementNode } from "@openuidev/lang-core";
import { describe, expect, it } from "vitest";
import { cutText, cutToBounds } from "./bounds";
import type { AliasShape } from "./vocabulary";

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

const element = (typeName: string, props: Record<string, unknown>): ElementNode =>
  ({ type: "element", typeName, props, partial: false, hasDynamicProps: true }) as unknown as ElementNode;
const shape = (textBounds: Record<string, number>): AliasShape => ({
  contract: "x/y@1",
  params: new Map(Object.keys(textBounds).map((name) => [name, "string"])),
  writes: new Set(),
  textBounds: new Map(Object.entries(textBounds)),
});
const SHAPES = new Map([
  ["ButtonV1", shape({ label: 80, answer: 500 })],
  ["CardV1", shape({ title: 10 })],
  ["StackV1", shape({})],
]);

describe("cutToBounds", () => {
  it("cuts each string prop past its bound, on a code-point boundary", () => {
    const button = element("ButtonV1", { label: "x".repeat(81), answer: `${"y".repeat(499)}🙂1` });
    const cut = cutToBounds(button, SHAPES);
    expect(cut.props).toEqual({ label: "x".repeat(80), answer: "y".repeat(499) });
  });

  it("reaches every element of the tree: children in arrays and in single slots", () => {
    const tree = element("CardV1", {
      title: "a long title",
      children: [element("StackV1", { children: [element("ButtonV1", { label: "x".repeat(90) })] })],
    });
    const cut = cutToBounds(tree, SHAPES) as unknown as { props: { title: string; children: Array<{ props: { children: Array<{ props: { label: string } }> } }> } };
    expect(cut.props.title).toBe("a long tit");
    expect(cut.props.children[0]!.props.children[0]!.props.label).toBe("x".repeat(80));
  });

  it("returns the same tree, node for node, when nothing is past its bound", () => {
    const inner = element("ButtonV1", { label: "Go", answer: "Yes" });
    const tree = element("CardV1", { title: "Short", children: [inner] });
    expect(cutToBounds(tree, SHAPES)).toBe(tree);
  });

  it("copies only the path to a cut node, and keeps its siblings", () => {
    const keep = element("ButtonV1", { label: "Go" });
    const tree = element("StackV1", { children: [keep, element("ButtonV1", { label: "x".repeat(81) })] });
    const cut = cutToBounds(tree, SHAPES) as unknown as { props: { children: unknown[] } };
    expect(cut).not.toBe(tree);
    expect(cut.props.children[0]).toBe(keep);
  });

  it("leaves a prop with no bound, an alias with no shape, and text that is not a prop's own value", () => {
    const long = "x".repeat(600);
    const tree = element("StackV1", {
      note: long,
      children: [element("UnknownV1", { label: long }), element("ButtonV1", { extra: [long], meta: { text: long } })],
    });
    expect(cutToBounds(tree, SHAPES)).toBe(tree);
  });

  it("leaves a reactive binding marker alone", () => {
    const marker = { __reactive: "assign", target: "$level", expr: { k: "StateRef", n: "$value" } };
    const tree = element("ButtonV1", { label: marker });
    expect(cutToBounds(tree, SHAPES)).toBe(tree);
  });
});
