// Pages from BB 0.51's captured DOM (fixtures/bb-0.51.0/): a test loads a region into its jsdom
// document and runs the probe's own code over it. Variants are small named edits of the captured
// page, never new BB markup (genui-next's own goes in with own()); an edit whose selector matches
// nothing throws, so a stale edit can't pass.
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { FIXTURES, fixtureFile } from "./fixtures/files.ts";

export { FIXTURES };

interface Region {
  /** <html>'s inherited computed styles when the region was captured. */
  htmlComputed?: Record<string, string>;
  status: "capture" | "gap";
  reason?: string;
  root?: string;
  route?: string;
  state?: string;
  /** The <html> element's attributes when the region was captured (its theme class, say). */
  html?: Record<string, string>;
}

export type Edit =
  | { kind: "remove"; css: string }
  | { kind: "later"; css: string; ms: number }
  | { kind: "text"; css: string; value: string }
  | { kind: "attr"; css: string; name: string; value: string | null }
  | { kind: "computed"; css: string; props: Record<string, string>; attribute: string }
  | { kind: "from"; region: string; css: string; into: string }
  | { kind: "own"; css: string; markup: string };

/** Removes every match. */
export const remove = (css: string): Edit => ({ kind: "remove", css });
/** Takes every match out and puts it back where it was after `ms` (a reply arriving late, say). */
export const later = (css: string, ms: number): Edit => ({ kind: "later", css, ms });
/** Sets every match's text. */
export const text = (css: string, value: string): Edit => ({ kind: "text", css, value });
/** Sets an attribute on every match, or removes it when the value is null. */
export const attr = (css: string, name: string, value: string | null): Edit => ({ kind: "attr", css, name, value });
/**
 * States computed styles jsdom can't work out (it has no cascade), as JSON on every match, merged with
 * what is there: data-computed for the element's own, data-computed-before for its ::before, and
 * data-computed-bb for what BB's own styles give.
 */
export const computed = (css: string, props: Record<string, string>, attribute = "data-computed"): Edit => ({ kind: "computed", css, props, attribute });
/** Appends a copy of the first match in another captured region to the first match of `into`. */
export const from = (region: string, css: string, into: string): Edit => ({ kind: "from", region, css, into });
/**
 * Appends genui-next's own markup (a fence, a card) to the first match, after what is captured there:
 * the one way a test adds markup, and never BB's (R2 holds the test's literals to that).
 */
export const own = (css: string, markup: string): Edit => ({ kind: "own", css, markup });

/** The computed styles a capture records (the registry's COMPUTED), and how an omitted one is implied. */
type Rule = { inherited?: true; initial?: string; only?: "::before" };
/** A registry entry as a test reads it: its selector, and the attribute it names, if any. */
type Entry = { css: string; attr?: string };
const REGISTRY = new Function(`${readFileSync(join(dirname(fileURLToPath(import.meta.url)), "bb-dom.js"), "utf8")}\nreturn { BB, COMPUTED };`)() as {
  BB: Readonly<Record<string, Entry>>;
  COMPUTED: Readonly<Record<string, Rule>>;
};
/** The registry's selectors (bb-dom.js), for a test's edits and reads of a fixture page. */
export const BB = REGISTRY.BB;
export const COMPUTED = REGISTRY.COMPUTED;

const stated = (el: Element, attribute: string, prop: string): string | undefined => {
  const own = el.getAttribute(attribute);
  return own === null ? undefined : (JSON.parse(own) as Record<string, string>)[prop];
};

/**
 * An element's computed style as captured (font-family is its first family), or its ::before's: its
 * own stated value, else for an inherited property its parent's (a ::before's parent is its element),
 * else the initial value ("currentcolor": its own color). A computed() edit's value is its own, so it
 * wins. A ::before the capture found without content reads content "none".
 */
export function computedOf(element: Element, prop: string, pseudo?: "::before"): string {
  const rule = COMPUTED[prop];
  if (rule === undefined) throw new Error(`computedOf: ${prop} is not a property the capture records (bb-dom.js COMPUTED)`);
  if (rule.only !== undefined && pseudo !== rule.only) throw new Error(`computedOf: ${prop} is recorded on a ${rule.only} only`);
  if (pseudo === "::before") {
    const own = stated(element, "data-computed-before", prop);
    if (own !== undefined) return own;
    if (prop === "content") return element.hasAttribute("data-computed-before") ? "normal" : "none";
    if (rule.inherited) return computedOf(element, prop);
    return rule.initial === "currentcolor" ? computedOf(element, "color", pseudo) : rule.initial!;
  }
  const own = stated(element, "data-computed", prop);
  if (own !== undefined) return own;
  if (!rule.inherited) return rule.initial === "currentcolor" ? computedOf(element, "color") : rule.initial!;
  for (let el = element.parentElement; el !== null; el = el.parentElement) {
    const value = stated(el, "data-computed", prop);
    if (value !== undefined) return value;
  }
  throw new Error(`computedOf: nothing above <${element.localName}> states ${prop}; is it inside a captured region?`);
}

/** Writes a node's inherited values on it, so it keeps them wherever it is put (from, later). */
function materialise(node: Element) {
  const own = node.hasAttribute("data-computed") ? (JSON.parse(node.getAttribute("data-computed")!) as Record<string, string>) : {};
  for (const [prop, rule] of Object.entries(COMPUTED)) {
    if (!rule.inherited || own[prop] !== undefined) continue;
    try {
      own[prop] = computedOf(node, prop);
    } catch {
      // Nothing above it states this one: a page without captured styles.
    }
  }
  if (Object.keys(own).length > 0) node.setAttribute("data-computed", JSON.stringify(own));
}

const show = (edit: Edit) =>
  edit.kind === "from" ? `from(${JSON.stringify(edit.region)}, ${JSON.stringify(edit.css)})` : `${edit.kind}(${JSON.stringify(edit.css)})`;

/**
 * Each fixture file, parsed once per document: a page is a copy of its template. Parsing a thread page
 * takes ~70 ms and copying it ~25. A file is read once, so a test must not change a fixture file
 * under a document that has loaded it.
 */
const parsed = new WeakMap<Document, Map<string, HTMLTemplateElement>>();
function templateOf(doc: Document, file: string, markup: () => string): HTMLTemplateElement {
  let byFile = parsed.get(doc);
  if (byFile === undefined) parsed.set(doc, (byFile = new Map()));
  let template = byFile.get(file);
  if (template === undefined) {
    template = doc.createElement("template");
    template.innerHTML = markup();
    byFile.set(file, template);
  }
  return template;
}

/** Each page element's counterpart in BB's own capture of the page: see bbPage's `bbOwn`. */
const twins = new WeakMap<Element, Element>();
/**
 * The element as BB's own capture of the same page has it (outside the document), when the page was
 * loaded with `bbOwn`; null for markup an edit added, and on a page loaded without one.
 */
export const bbOwnOf = (element: Element): Element | null => twins.get(element) ?? null;

/** A copy of a region's capture outside the document, its root carrying what it inherited from <html>. */
function copyOf(doc: Document, entry: Region, template: HTMLTemplateElement): DocumentFragment {
  const source = doc.createElement("template");
  source.content.append(template.content.cloneNode(true));
  const root = source.content.firstElementChild;
  if (entry.htmlComputed !== undefined && root !== null) root.setAttribute("data-computed", JSON.stringify({ ...entry.htmlComputed, ...JSON.parse(root.getAttribute("data-computed") ?? "{}") }));
  return source.content;
}

/**
 * Loads a captured region into the document's body, sets the <html> attributes it was captured with,
 * applies the edits in order and returns the region's root. A region the index lists as a gap refuses.
 * `bbOwn` names BB's own capture of the same page (`timeline.running` for `timeline.running.chat-on`,
 * captured with genui-next's restyle off): each captured element is paired with the one in the same
 * place there, for bbOwnOf, before the edits. The two must have the same elements in the same order.
 */
export function bbPage(
  region: string,
  edits: readonly Edit[] = [],
  { fixtures = FIXTURES, document: doc = document, bbOwn }: { fixtures?: string; document?: Document; bbOwn?: string } = {},
): Element {
  const index = JSON.parse(readFileSync(join(fixtures, "index.json"), "utf8")) as { regions: Record<string, Region> };
  const html = (name: string) => {
    const entry = index.regions[name];
    if (entry === undefined) throw new Error(`bbPage: ${name} is not in the fixture index`);
    if (entry.status !== "capture") throw new Error(`bbPage: ${name} is not captured (${entry.reason ?? "no reason given"})`);
    const file = join(fixtures, fixtureFile(name));
    return { entry, template: templateOf(doc, file, () => readFileSync(file, "utf8")) };
  };
  const { entry, template } = html(region);
  for (const name of doc.documentElement.getAttributeNames()) doc.documentElement.removeAttribute(name);
  for (const [name, value] of Object.entries(entry.html ?? {})) doc.documentElement.setAttribute(name, value);
  if (entry.htmlComputed !== undefined) doc.documentElement.setAttribute("data-computed", JSON.stringify(entry.htmlComputed));
  doc.body.replaceChildren(template.content.cloneNode(true));
  const root = doc.body.firstElementChild!;
  if (bbOwn !== undefined) {
    const twin = html(bbOwn);
    const mine = [...doc.body.querySelectorAll("*")];
    const theirs = [...copyOf(doc, twin.entry, twin.template).querySelectorAll("*")];
    const tag = (el: Element | undefined) => (el === undefined ? "nothing" : `<${el.localName}>`);
    for (let i = 0; i < Math.max(mine.length, theirs.length); i += 1) {
      if (mine[i]?.localName !== theirs[i]?.localName) throw new Error(`bbPage: ${region} and its twin ${bbOwn} differ at element ${i}: ${tag(mine[i])} and ${tag(theirs[i])}`);
    }
    mine.forEach((el, i) => twins.set(el, theirs[i]!));
  }

  const all = (css: string, edit: Edit, scope: ParentNode = doc) => {
    const found = [...scope.querySelectorAll(css)];
    if (found.length === 0) throw new Error(`bbPage: ${region}: ${show(edit)} matches nothing`);
    return found;
  };
  for (const edit of edits) {
    if (edit.kind === "remove") for (const node of all(edit.css, edit)) node.remove();
    else if (edit.kind === "text") for (const node of all(edit.css, edit)) node.textContent = edit.value;
    else if (edit.kind === "attr") {
      for (const node of all(edit.css, edit)) {
        if (edit.value === null) node.removeAttribute(edit.name);
        else node.setAttribute(edit.name, edit.value);
      }
    } else if (edit.kind === "computed") {
      for (const node of all(edit.css, edit)) {
        const before = node.hasAttribute(edit.attribute) ? (JSON.parse(node.getAttribute(edit.attribute)!) as Record<string, string>) : {};
        node.setAttribute(edit.attribute, JSON.stringify({ ...before, ...edit.props }));
      }
    } else if (edit.kind === "own") {
      all(edit.css, edit)[0]!.insertAdjacentHTML("beforeend", edit.markup);
    } else if (edit.kind === "later") {
      for (const node of all(edit.css, edit)) {
        const parent = node.parentNode!;
        const next = node.nextSibling;
        materialise(node);
        node.remove();
        setTimeout(() => parent.insertBefore(node, next !== null && next.parentNode === parent ? next : null), edit.ms);
      }
    } else {
      const other = html(edit.region);
      // Its <html> styles too, so the node keeps what it inherited in its own region.
      const [node] = all(edit.css, edit, copyOf(doc, other.entry, other.template));
      materialise(node);
      const into = doc.querySelector(edit.into);
      if (into === null) throw new Error(`bbPage: ${region}: from(…, ${JSON.stringify(edit.into)}) matches nothing`);
      into.append(doc.importNode(node, true));
    }
  }
  return root;
}

/**
 * A captured thread page (thread.column) whose reply holds genui-next's `markup` (its fences) where BB
 * mounts a fence, in place of the captured one; `edits` then apply as bbPage's do. Returns the root.
 */
export const replyPage = (markup: string, edits: readonly Edit[] = []) =>
  bbPage("thread.column", [remove("[data-gnx-fence-frame]"), own(BB.fenceMount!.css, markup), ...edits]);
