// Bounds on a prop's text as packs declare them (schema.ts), held at the
// fence's evaluation: every string an element's prop holds, literal or
// joined with $variables, is cut to the prop's maxLength before any view
// sees it, never refused, since a joined one moves with the card's state.
// The zod schemas of prop and payload types are in vocabulary.ts.
import type { ElementNode } from "@openuidev/lang-core";
import type { AliasShape } from "./vocabulary";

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

const isElement = (value: unknown): value is ElementNode =>
  typeof value === "object" && value !== null && (value as { type?: unknown }).type === "element";

/**
 * The evaluated tree with every element's string props cut to their
 * bounds (`AliasShape.textBounds`). Only a prop's own value is a prop's
 * text; text inside an array or an object prop is not. Nodes with nothing to
 * cut are returned as they are, so an unchanged tree is the same tree.
 */
export function cutToBounds(root: ElementNode, shapes: ReadonlyMap<string, AliasShape>): ElementNode {
  const visit = (value: unknown): unknown => {
    if (Array.isArray(value)) {
      let changed = false;
      const items = value.map((item) => {
        const next = visit(item);
        if (next !== item) changed = true;
        return next;
      });
      return changed ? items : value;
    }
    if (!isElement(value)) return value;
    const bounds = shapes.get(value.typeName)?.textBounds;
    let props: Record<string, unknown> | null = null;
    for (const [name, prop] of Object.entries(value.props)) {
      let next = visit(prop);
      const bound = bounds?.get(name);
      if (typeof next === "string" && bound !== undefined) next = cutText(next, bound);
      if (next === prop) continue;
      props ??= { ...value.props };
      props[name] = next;
    }
    return props === null ? value : { ...value, props };
  };
  return visit(root) as ElementNode;
}
