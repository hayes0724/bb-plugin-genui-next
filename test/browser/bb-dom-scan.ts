// The scanners behind bb-dom.test.ts's R rows. They read code only: TypeScript's parser finds the
// string and template literals and the evaluate calls, so comments and header prose never count.
import ts from "typescript";

/** BB's attribute and class hooks: a literal holding one names BB's DOM (R1, R2). */
export const HOOKS = Object.freeze([
  "data-sidebar-",
  "data-timeline-",
  "data-app-composer",
  "bb-thread",
  "animate-shine",
  "data-motion",
  "thread-detail-",
  "root-compose-",
  "ProseMirror",
  "xterm",
  "data-promptbox",
  "data-follow-up-composer",
  "data-markdown-preview",
  "thread-scrollbar",
  "data-scroll-footer",
  "data-message-column",
  "data-testid",
  "data-icon",
]);

/** The page methods whose callback runs in the browser, and which argument is the callback. */
export const CALLBACK_AT: Readonly<Record<string, number>> = Object.freeze({ evaluate: 0, evaluateHandle: 0, evaluateOnNewDocument: 0, waitForFunction: 0, $eval: 1, $$eval: 1 });

type Literal = { text: string; line: number };
const parse = (source: string) => ts.createSourceFile("probe.js", source, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS);
const lineOf = (file: ts.SourceFile, node: ts.Node) => file.getLineAndCharacterOfPosition(node.getStart(file)).line + 1;

/** A check's name, the first argument of expect(...): prose a reader sees, not a selector. */
const isCheckName = (node: ts.Node) =>
  node.parent !== undefined && ts.isCallExpression(node.parent) && ts.isIdentifier(node.parent.expression) && node.parent.expression.text === "expect" && node.parent.arguments[0] === node;

/** Every string and template literal in the code, a template's pieces joined with "${}"; check names aside. */
export function literals(source: string): Literal[] {
  const file = parse(source);
  const out: Literal[] = [];
  const visit = (node: ts.Node) => {
    if (isCheckName(node)) return;
    if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) out.push({ text: node.text, line: lineOf(file, node) });
    else if (ts.isTemplateExpression(node)) out.push({ text: [node.head.text, ...node.templateSpans.map((span) => span.literal.text)].join("${}"), line: lineOf(file, node) });
    ts.forEachChild(node, visit);
  };
  visit(file);
  return out;
}

const MARKUP = /<[a-z][\w-]*[\s>/]/i;
const ARIA_LABEL = /\[aria-label\s*([~|^$*]?=)\s*["']?([^"'\]]+)/g;

/**
 * R1: literals naming BB's DOM outside the registry: a hook, an [aria-label=…] value that is not
 * one of genui-next's own labels (exactly as the probe writes it), or a label text the registry
 * holds (the whole literal, or its start, as a startsWith comparison has it).
 */
export function hookFindings(source: string, { ownLabels, texts }: { ownLabels: readonly string[]; texts: readonly string[] }): string[] {
  const found: string[] = [];
  for (const { text, line } of literals(source)) {
    // Markup is R2's to judge (handMarkup), pending list and all.
    if (MARKUP.test(text)) continue;
    for (const hook of HOOKS) if (text.includes(hook)) found.push(`${line}: ${hook} in ${JSON.stringify(text.slice(0, 80))}`);
    for (const [, , value] of text.matchAll(ARIA_LABEL)) if (!ownLabels.includes(value)) found.push(`${line}: BB's aria-label "${value}"`);
    for (const label of texts) if (text === label || (text.startsWith(label) && /^\W/.test(text.slice(label.length)))) found.push(`${line}: BB's label text "${label}"`);
  }
  return found;
}

/** R2: literals that are markup (a tag) carrying a BB hook. */
export function handMarkup(source: string): string[] {
  return literals(source)
    .filter(({ text }) => MARKUP.test(text))
    .flatMap(({ text, line }) => HOOKS.filter((hook) => text.includes(hook)).map((hook) => `${line}: ${hook}`));
}

/**
 * R3: evaluate callbacks that name BB, or anything else of the probe's own scope: the page has
 * only its globals and the callback's arguments. A literal callback is read where it is; a named one at its
 * declaration in the file; a callback that is an enclosing function's parameter at every call of
 * that function. Anything else fails, naming the call.
 */
/** The names bb-dom.js declares before every probe; like BB, none of them exists in the page. */
const REGISTRY_NAMES = new Set(["BB", "COMPUTED"]);

const METHODS = new Set(["getPropertyValue", "getPropertyPriority", "setProperty", "removeProperty", "item", "length", "cssText"]);
const kebab = (name: string) => name.replace(/[A-Z]/g, (c) => `-${c.toLowerCase()}`).replace(/^webkit-/, "-webkit-");

/**
 * The computed-style properties a probe reads by name: getComputedStyle(...).someProp, or
 * .getPropertyValue("some-prop"), directly or through a variable it was assigned to. A read by a
 * computed name (getPropertyValue(prop)) can't be resolved here; those are listed from their sources.
 */
export function styleReads(source: string): Array<{ prop: string; line: number }> {
  const file = parse(source);
  const styles = new Set<string>();
  const isStyleCall = (node: ts.Node) => ts.isCallExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === "getComputedStyle";
  const collect = (node: ts.Node) => {
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer) {
      const init = ts.isConditionalExpression(node.initializer) ? [node.initializer.whenTrue, node.initializer.whenFalse] : [node.initializer];
      if (init.some(isStyleCall)) styles.add(node.name.text);
    }
    ts.forEachChild(node, collect);
  };
  collect(file);
  const isStyle = (node: ts.Node) => isStyleCall(node) || (ts.isIdentifier(node) && styles.has(node.text));
  const out: Array<{ prop: string; line: number }> = [];
  const visit = (node: ts.Node) => {
    if (ts.isPropertyAccessExpression(node) && isStyle(node.expression) && !METHODS.has(node.name.text)) out.push({ prop: kebab(node.name.text), line: lineOf(file, node) });
    if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression) && node.expression.name.text === "getPropertyValue" && isStyle(node.expression.expression)) {
      const [arg] = node.arguments;
      if (arg !== undefined && (ts.isStringLiteral(arg) || ts.isNoSubstitutionTemplateLiteral(arg))) out.push({ prop: arg.text, line: lineOf(file, node) });
    }
    ts.forEachChild(node, visit);
  };
  visit(file);
  return out;
}

export function callbackLeaks(source: string): string[] {
  const file = parse(source);
  const found: string[] = [];
  const functions = new Map<string, ts.Node>();
  const calls: ts.CallExpression[] = [];
  const visit = (node: ts.Node) => {
    if (ts.isFunctionDeclaration(node) && node.name) functions.set(node.name.text, node);
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer && (ts.isArrowFunction(node.initializer) || ts.isFunctionExpression(node.initializer))) functions.set(node.name.text, node.initializer);
    if (ts.isCallExpression(node)) calls.push(node);
    ts.forEachChild(node, visit);
  };
  visit(file);
  // Every name the probe declares, and where: a callback may use a name only if it declares it itself.
  const declarations: Array<{ name: string; node: ts.Node }> = [];
  const collect = (node: ts.Node) => {
    if ((ts.isVariableDeclaration(node) || ts.isParameter(node) || ts.isFunctionDeclaration(node) || ts.isFunctionExpression(node) || ts.isClassDeclaration(node) || ts.isBindingElement(node)) && node.name && ts.isIdentifier(node.name)) declarations.push({ name: node.name.text, node });
    ts.forEachChild(node, collect);
  };
  collect(file);
  const inside = (node: ts.Node, root: ts.Node) => node.pos >= root.pos && node.end <= root.end;
  /** Where a declaration is visible: its function for a parameter, its block or function for the rest. */
  const scopeOf = (node: ts.Node): ts.Node => {
    let at: ts.Node | undefined = node.parent;
    const parameter = ts.isParameter(node) || (ts.isBindingElement(node) && ts.findAncestor(node, ts.isParameter) !== undefined);
    if (ts.isFunctionExpression(node)) return node;
    while (at && !(parameter ? ts.isFunctionLike(at) : ts.isBlock(at) || ts.isSourceFile(at) || ts.isFunctionLike(at) || ts.isForStatement(at) || ts.isForOfStatement(at) || ts.isForInStatement(at) || ts.isCatchClause(at))) at = at.parent;
    return at ?? file;
  };
  const isReference = (id: ts.Identifier) => {
    const parent = id.parent;
    if (ts.isPropertyAccessExpression(parent) && parent.name === id) return false;
    if ((ts.isPropertyAssignment(parent) || ts.isMethodDeclaration(parent) || ts.isPropertyDeclaration(parent)) && parent.name === id) return false;
    if (ts.isBindingElement(parent) && parent.propertyName === id) return false;
    if ((ts.isVariableDeclaration(parent) || ts.isParameter(parent) || ts.isFunctionDeclaration(parent) || ts.isBindingElement(parent)) && parent.name === id) return false;
    if (ts.isLabeledStatement(parent) || ts.isBreakOrContinueStatement(parent)) return false;
    return true;
  };
  /** The probe-scope names a callback uses: declared in the probe outside it, and not inside it. */
  const freeNames = (fn: ts.Node): string[] => {
    const own = new Set(declarations.filter((d) => inside(d.node, fn)).map((d) => d.name));
    const outer = new Set(declarations.filter((d) => !inside(d.node, fn) && inside(fn, scopeOf(d.node))).map((d) => d.name));
    const used = new Set<string>();
    const walk = (node: ts.Node) => {
      if (ts.isIdentifier(node) && isReference(node) && !own.has(node.text) && (outer.has(node.text) || REGISTRY_NAMES.has(node.text))) used.add(node.text);
      ts.forEachChild(node, walk);
    };
    walk(fn);
    return [...used].sort();
  };
  const namesBB = (node: ts.Node): boolean => freeNames(node).length > 0;
  const leakText = (node: ts.Node) => {
    const names = freeNames(node);
    return names.includes("BB") && names.length === 1 ? "names BB" : `names the probe's ${names.join(", ")}`;
  };
  const calleeName = (call: ts.CallExpression) => (ts.isPropertyAccessExpression(call.expression) ? call.expression.name.text : ts.isIdentifier(call.expression) ? call.expression.text : null);

  const check = (arg: ts.Expression, at: string, seen: Set<string>) => {
    if (ts.isArrowFunction(arg) || ts.isFunctionExpression(arg)) {
      if (namesBB(arg)) found.push(`${at}: the callback ${leakText(arg)}`);
      return;
    }
    if (ts.isStringLiteral(arg) || ts.isNoSubstitutionTemplateLiteral(arg)) {
      if (/\bBB\b/.test(arg.text)) found.push(`${at}: the expression names BB`);
      return;
    }
    if (ts.isTemplateExpression(arg)) {
      // Source built as text, `(${fn})(${args})`: a span written as "(${x})" is code and is checked;
      // the others are data the page receives, as arguments are.
      const pieces = [arg.head.text, ...arg.templateSpans.map((span) => span.literal.text)];
      if (pieces.some((piece) => /\bBB\b/.test(piece))) found.push(`${at}: the expression names BB`);
      arg.templateSpans.forEach((span, i) => {
        // The function being called, "(${fn})(": checked in full.
        if (pieces[i].endsWith("(") && pieces[i + 1].startsWith(")(")) return check(span.expression, at, seen);
        // Anything else is data, except functions it carries as source (String(fn)): those are code,
        // whether named here or passed in through a parameter.
        const visitSpan = (node: ts.Node) => {
          if (ts.isIdentifier(node) && functions.has(node.text)) check(node, at, seen);
          else if (ts.isIdentifier(node)) passedFunctions(node, at, seen);
          ts.forEachChild(node, visitSpan);
        };
        visitSpan(span.expression);
      });
      return;
    }
    if (!ts.isIdentifier(arg)) {
      found.push(`${at}: a callback R3 cannot resolve (${arg.getText(file).slice(0, 40)})`);
      return;
    }
    const declared = functions.get(arg.text);
    if (declared) {
      if (namesBB(declared)) found.push(`${at}: ${arg.text}, the callback, ${leakText(declared)}`);
      return;
    }
    // A parameter of an enclosing function: check what every call of that function passes.
    let scope: ts.Node | undefined = arg.parent;
    while (scope && !(ts.isFunctionLike(scope) && (scope as ts.SignatureDeclaration).parameters?.some((p) => ts.isIdentifier(p.name) && p.name.text === arg.text))) scope = scope.parent;
    if (!scope) {
      found.push(`${at}: ${arg.text}, a callback R3 cannot resolve`);
      return;
    }
    const owner = ts.isFunctionDeclaration(scope) && scope.name ? scope.name.text : ts.isVariableDeclaration(scope.parent) && ts.isIdentifier(scope.parent.name) ? scope.parent.name.text : null;
    const index = (scope as ts.SignatureDeclaration).parameters.findIndex((p) => ts.isIdentifier(p.name) && p.name.text === arg.text);
    if (owner === null || seen.has(owner)) {
      if (owner === null) found.push(`${at}: ${arg.text} is a parameter of an unnamed function`);
      return;
    }
    const uses = calls.filter((call) => calleeName(call) === owner);
    if (uses.length === 0) found.push(`${at}: ${arg.text} is a parameter of ${owner}, which is never called`);
    for (const use of uses) {
      const passed = use.arguments[index];
      if (passed) check(passed, `${lineOf(file, use)} (${owner}'s ${arg.text})`, new Set([...seen, owner]));
    }
  };

  function enclosingOwner(node: ts.Identifier) {
    let scope: ts.Node | undefined = node.parent;
    while (scope && !(ts.isFunctionLike(scope) && (scope as ts.SignatureDeclaration).parameters?.some((p) => ts.isIdentifier(p.name) && p.name.text === node.text))) scope = scope.parent;
    if (!scope) return null;
    const parameters = (scope as ts.SignatureDeclaration).parameters;
    const index = parameters.findIndex((p) => ts.isIdentifier(p.name) && p.name.text === node.text);
    const owner = ts.isFunctionDeclaration(scope) && scope.name ? scope.name.text : ts.isVariableDeclaration(scope.parent) && ts.isIdentifier(scope.parent.name) ? scope.parent.name.text : null;
    return { owner, index, rest: parameters[index].dotDotDotToken !== undefined };
  }
  function passedFunctions(node: ts.Identifier, at: string, seen: Set<string>) {
    const found = enclosingOwner(node);
    if (found === null || found.owner === null || seen.has(found.owner)) return;
    for (const use of calls.filter((call) => calleeName(call) === found.owner)) {
      const passed = found.rest ? use.arguments.slice(found.index) : use.arguments.slice(found.index, found.index + 1);
      for (const value of passed) {
        if (ts.isArrowFunction(value) || ts.isFunctionExpression(value) || (ts.isIdentifier(value) && functions.has(value.text))) check(value, `${lineOf(file, use)} (${found.owner}'s ${node.text})`, new Set([...seen, found.owner]));
      }
    }
  }

  for (const call of calls) {
    const name = calleeName(call);
    if (name === null || !Object.hasOwn(CALLBACK_AT, name) || !ts.isPropertyAccessExpression(call.expression)) continue;
    const arg = call.arguments[CALLBACK_AT[name]];
    if (!arg) continue;
    check(arg, `${lineOf(file, call)} ${name}`, new Set());
    arity(call, name, arg);
  }
  return found;

  /**
   * A call must pass every argument its callback needs: Puppeteer sends what the call passes, so a
   * dropped one is undefined in the page and throws only live. $eval, $$eval and an element handle's
   * evaluate (any receiver but the page or a frame) pass the element(s) first. A spread isn't counted.
   */
  function arity(call: ts.CallExpression, name: string, arg: ts.Expression) {
    const fn = ts.isArrowFunction(arg) || ts.isFunctionExpression(arg) ? arg : ts.isIdentifier(arg) ? functions.get(arg.text) : undefined;
    if (fn === undefined || call.arguments.some(ts.isSpreadElement)) return;
    const required = (fn as ts.SignatureDeclaration).parameters.filter((p) => !p.initializer && !p.dotDotDotToken && !p.questionToken).length;
    const receiver = (call.expression as ts.PropertyAccessExpression).expression;
    const receiverName = ts.isIdentifier(receiver) ? receiver.text : ts.isPropertyAccessExpression(receiver) ? receiver.name.text : "";
    const onPage = /^(page|frame)$/i.test(receiverName) || /(Page|Frame)$/.test(receiverName);
    const element = name === "$eval" || name === "$$eval" || !onPage ? 1 : 0;
    const data = Math.max(0, call.arguments.length - CALLBACK_AT[name] - (name === "waitForFunction" ? 2 : 1));
    const passes = data + element;
    if (required <= passes) return;
    const what = fn === arg ? "the callback" : `${(arg as ts.Identifier).text}, the callback,`;
    const plural = (n: number) => `${n} argument${n === 1 ? "" : "s"}`;
    found.push(`${lineOf(file, call)} ${name}: ${what} needs ${plural(required)}, the call passes ${passes}`);
  }
}

export type Count = number | "some";
export type Entry = { css: string | ((value: string) => string); sample?: string; text?: string; attr?: string; id?: string; in: Record<string, Count> };

/** A fixture index region: captured or a gap; `context` marks one no entry needs to read, with why. */
export type IndexRegion = { status: string; context?: string };

/** I3: the captured regions no entry reads, except those the index marks context. */
export function unreadRegions(regions: Record<string, IndexRegion>, entries: Record<string, Entry>): string[] {
  const used = new Set(Object.values(entries).flatMap((entry) => Object.keys(entry.in)));
  return Object.entries(regions)
    .filter(([name, region]) => region.status === "capture" && region.context === undefined && !used.has(name))
    .map(([name]) => name);
}

/**
 * S: an entry against one captured region's HTML. Returns null when it matches the declared number
 * of times, else what is wrong: the count it found and the first match's opening tag, or that jsdom
 * cannot parse the selector (its own failure, not a count of 0).
 */
export function regionMismatch(html: string, entry: Entry, count: Count): string | null {
  const page = new DOMParser().parseFromString(html, "text/html");
  const css = typeof entry.css === "function" ? entry.css(entry.sample ?? "") : entry.css;
  let matches: Element[];
  try {
    matches = [...page.querySelectorAll(css)];
  } catch (error) {
    return `jsdom cannot parse ${JSON.stringify(css)}: ${(error as Error).message}`;
  }
  if (entry.text !== undefined) matches = matches.filter((el) => (el.getAttribute("aria-label") ?? el.textContent ?? "").trim().startsWith(entry.text!));
  const ok = count === "some" ? matches.length > 0 : matches.length === count;
  if (ok) return null;
  const first = matches[0]?.outerHTML;
  return `${matches.length} matches of ${JSON.stringify(css)}, expected ${count}${first === undefined ? "" : `; first ${first.slice(0, first.indexOf(">") + 1)}`}`;
}
