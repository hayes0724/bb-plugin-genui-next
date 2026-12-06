// Test-only: how every test observes a consuming surface. The rule this module
// owns: a surface check reads the consumer's effective result, never an input
// to it. A setting's stored value, a CSS variable's text, a marker attribute or
// the generated style text can all be right while the surface is wrong (a rule
// keyed to a selector that never matches, a literal where the variable should
// be), so a check reads the element the setting is meant to change:
//
// - `css`: the consumer's computed value for a property, with var() resolved
//   against the consumer's own custom properties (effectiveStyle).
// - `present`: whether the consumer is in the page (a layer that mounts).
// - `dom`: a DOM property of the consumer (a video's `paused`).
//
// jsdom applies the cascade and inherits custom properties but does not
// substitute var(), so effectiveStyle does that part, following CSS: a
// missing variable takes its fallback, and one with no fallback makes the
// whole value invalid, read here as "".
//
// Not imported by the plugin bundles.

export type SurfaceRead = { css: string } | { present: true } | { dom: string };

/** One row of a surface table: where to look, what to read, and what it shows at the default and at the sample. */
export interface SurfaceReading {
  /** A selector for the consuming element in the rendered page. */
  consumer: string;
  read: SurfaceRead;
  atDefault: unknown;
  atSample: unknown;
}

const MAX_DEPTH = 32;

/** Splits `name, fallback` at the first top-level comma. */
function splitArguments(body: string): [string, string | undefined] {
  let depth = 0;
  for (let index = 0; index < body.length; index += 1) {
    const char = body[index];
    if (char === "(") depth += 1;
    else if (char === ")") depth -= 1;
    else if (char === "," && depth === 0) return [body.slice(0, index).trim(), body.slice(index + 1).trim()];
  }
  return [body.trim(), undefined];
}

/** Substitutes every var() in `value`; null when one is missing and has no fallback, or the chain is too deep. */
function substitute(style: CSSStyleDeclaration, value: string, depth: number): string | null {
  if (depth > MAX_DEPTH) return null;
  let result = "";
  let rest = value;
  for (;;) {
    const start = rest.indexOf("var(");
    if (start === -1) return result + rest;
    let depthInside = 1;
    let end = start + 4;
    for (; end < rest.length && depthInside > 0; end += 1) {
      if (rest[end] === "(") depthInside += 1;
      else if (rest[end] === ")") depthInside -= 1;
    }
    if (depthInside !== 0) return null;
    const [name, fallback] = splitArguments(rest.slice(start + 4, end - 1));
    const custom = style.getPropertyValue(name).trim();
    const replacement =
      custom !== ""
        ? substitute(style, custom, depth + 1)
        : fallback === undefined
          ? null
          : substitute(style, fallback, depth + 1);
    if (replacement === null) return null;
    result += rest.slice(0, start) + replacement;
    rest = rest.slice(end);
  }
}

/** The element's computed value for `property`, with var() resolved; "" when invalid. An undeclared property reads as jsdom computes it, often its initial value. */
export function effectiveStyle(element: Element, property: string): string {
  const style = getComputedStyle(element);
  return substitute(style, style.getPropertyValue(property).trim(), 0) ?? "";
}

/** What the page shows for one reading. A css or dom reading needs exactly one consumer. */
export function readSurface(reading: SurfaceReading): unknown {
  const consumers = document.querySelectorAll(reading.consumer);
  const { read } = reading;
  if ("present" in read) return consumers.length > 0;
  if (consumers.length !== 1) return `<${consumers.length} consumers>`;
  const consumer = consumers[0]!;
  if ("css" in read) return effectiveStyle(consumer, read.css);
  return (consumer as unknown as Record<string, unknown>)[read.dom];
}

/** A short name for a reading in test messages. */
export function describeReading(reading: SurfaceReading): string {
  const { read } = reading;
  const what = "css" in read ? read.css : "dom" in read ? `.${read.dom}` : "present";
  return `${reading.consumer} ${what}`;
}

/**
 * Disables the consuming rule of a CSS reading (the property is unset on the
 * consumer, overriding every rule) and returns the undo. A check that reads
 * the effect sees the change; one that reads an input would not.
 */
export function neutralize(reading: SurfaceReading): () => void {
  if (!("css" in reading.read)) throw new Error(`${describeReading(reading)}: only a CSS reading has a rule to disable.`);
  const style = document.createElement("style");
  style.setAttribute("data-gnx-test-neutralize", "");
  style.textContent = `${reading.consumer} { ${reading.read.css}: unset !important; }`;
  document.head.append(style);
  return () => style.remove();
}
