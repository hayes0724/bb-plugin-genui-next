// Every way theme sync commits, checked on the syntax tree rather than the
// text, so an alias, a renamed import or a re-export cannot slip past it:
//
// - the store's operations under a claim (publishPreset, failActivation,
//   foldPlain) are called only by the commit step;
// - the commit step (commitStep) only by the run module;
// - the run module's committing entries (executeRun, commitFailure) only by
//   the service, and there only inside its commit guard: as the body of a
//   work function passed to guarded(), with the deps the guard hands it;
// - in theme sync, the store's transact (an edit) only the same way.
//
// Each of these names may be referenced only where the table below says, and
// only in the form it says: a reference of any other kind (an alias, a
// destructured binding, a re-export, a string naming it, however the string
// is spelled) is a finding. The run
// and commit modules may not be imported whole (namespace, import(), require
// or export *), so their entries are reached only by name. What this cannot
// see is a computed name on the store object (store["fold" + "Plain"]); the
// types catch the commit entries there (RunDeps.onCommitted is required, and
// only the guard supplies it).
import { readFileSync, readdirSync } from "node:fs";
import { posix } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { describe, expect, it } from "vitest";

const ROOT = fileURLToPath(new URL("../../", import.meta.url));
const SKIP = new Set(["node_modules", "dist", ".git"]);

const STORE = "features/appearance/store.ts";
const COMMIT = "features/theme-sync/commit.ts";
const RUN = "features/theme-sync/run.ts";
const SERVICE = "features/theme-sync/service.ts";
const SYNC = "features/theme-sync/";
/** Test support beside the sources: worlds that write the store directly. */
const TEST_SUPPORT = new Set(["features/theme-sync/harness.ts", "features/theme-sync/fixture-supplier.ts"]);
/** Modules whose committing entries are reached only by name. */
const WHOLE_IMPORT_FORBIDDEN = new Set([COMMIT, RUN]);

/**
 * How a reference may appear: `defines` anything (the module that owns the
 * operation); `declaration` a function declaration's name; `import` a named
 * import of the same name from `from`; `call` a direct call; `method` a call
 * of a property (store.publishPreset(...)); `guarded` a direct call with the
 * guard's deps as its first argument, and `guarded-store` a call of
 * deps.store.<name>, both written in a work function passed to guarded().
 */
type Form = "defines" | "declaration" | "import" | "call" | "method" | "guarded" | "guarded-store";
interface Rule {
  /** Files the rule covers (a path prefix); every file when absent. */
  scope?: string;
  where: Readonly<Record<string, readonly Form[]>>;
  /** For `import`: the module the name comes from. */
  from?: string;
}

const CLAIM_OPS: Rule = { where: { [STORE]: ["defines"], [COMMIT]: ["method"] } };
const COMMIT_STEP: Rule = { where: { [COMMIT]: ["declaration"], [RUN]: ["import", "call"] }, from: COMMIT };
const RUN_ENTRIES: Rule = { where: { [RUN]: ["declaration", "call"], [SERVICE]: ["import", "guarded"] }, from: RUN };

export const RULES: Readonly<Record<string, Rule>> = {
  publishPreset: CLAIM_OPS,
  failActivation: CLAIM_OPS,
  foldPlain: CLAIM_OPS,
  commitStep: COMMIT_STEP,
  executeRun: RUN_ENTRIES,
  commitFailure: RUN_ENTRIES,
  transact: { scope: SYNC, where: { [SERVICE]: ["guarded-store"] } },
  // The guard itself: one function declaration, only ever called.
  guarded: { scope: SERVICE, where: { [SERVICE]: ["declaration", "call"] } },
};

const covers = (rule: Rule, file: string) => !TEST_SUPPORT.has(file) && (rule.scope === undefined || file.startsWith(rule.scope));

/** The repository path a relative module specifier in `file` names, as a .ts file; null for a package. */
function resolve(file: string, specifier: string): string | null {
  if (!specifier.startsWith(".")) return null;
  const path = posix.normalize(posix.join(posix.dirname(file), specifier)).replace(/\.(js|ts|mjs|mts)$/, "");
  return `${path}.ts`;
}

const isFunctionLike = (node: ts.Node) =>
  ts.isArrowFunction(node) ||
  ts.isFunctionExpression(node) ||
  ts.isFunctionDeclaration(node) ||
  ts.isMethodDeclaration(node) ||
  ts.isGetAccessorDeclaration(node) ||
  ts.isSetAccessorDeclaration(node) ||
  ts.isConstructorDeclaration(node);

function enclosingFunction(node: ts.Node): ts.Node | null {
  for (let at = node.parent; at !== undefined; at = at.parent) if (isFunctionLike(at)) return at;
  return null;
}

/** The deps parameter's name when `fn` is a work function passed to guarded(), else null. */
function guardWork(fn: ts.Node | null): string | null {
  if (fn === null || !ts.isArrowFunction(fn) || !ts.isCallExpression(fn.parent)) return null;
  const call = fn.parent;
  if (!ts.isIdentifier(call.expression) || call.expression.text !== "guarded" || !call.arguments.includes(fn)) return null;
  const param = fn.parameters[0];
  return param !== undefined && ts.isIdentifier(param.name) ? param.name.text : null;
}

/** Why `id` is not in the guarded form, or null when it is. */
function unguarded(id: ts.Identifier, store: boolean): string | null {
  let call: ts.CallExpression;
  let deps: ts.Expression | undefined;
  if (store) {
    const access = id.parent;
    if (!ts.isPropertyAccessExpression(access) || access.name !== id || !ts.isCallExpression(access.parent) || access.parent.expression !== access) {
      return "is not called";
    }
    call = access.parent;
    deps = ts.isPropertyAccessExpression(access.expression) && access.expression.name.text === "store" ? access.expression.expression : undefined;
  } else {
    if (!ts.isCallExpression(id.parent) || id.parent.expression !== id) return "is not called directly";
    call = id.parent;
    deps = call.arguments[0];
  }
  const fn = enclosingFunction(call);
  const param = guardWork(fn);
  if (param === null) {
    for (let at = fn; at !== null; at = enclosingFunction(at)) if (guardWork(at) !== null) return "is called in a function nested in the guard's work";
    return "is called outside the commit guard";
  }
  if (deps === undefined || !ts.isIdentifier(deps) || deps.text !== param) return `is called with deps other than the guard's (${param})`;
  return null;
}

/** The kind of a reference, for the message. */
function kindOf(id: ts.Identifier): string {
  const parent = id.parent;
  if (ts.isImportSpecifier(parent)) return parent.propertyName !== undefined ? "renamed import" : "import";
  if (ts.isExportSpecifier(parent)) return "export";
  if (ts.isBindingElement(parent)) return "destructured binding";
  if (ts.isVariableDeclaration(parent) && parent.name === id) return "variable";
  if (ts.isFunctionDeclaration(parent) && parent.name === id) return "declaration";
  if (ts.isParameter(parent)) return "parameter";
  if (ts.isCallExpression(parent) && parent.expression === id) return "call";
  if (ts.isPropertyAccessExpression(parent) && parent.name === id) {
    return ts.isCallExpression(parent.parent) && parent.parent.expression === parent ? "method call" : "property reference";
  }
  return "reference";
}

/** Why the reference `id` (in a file the rule covers) breaks the rule, or null when it follows it. */
function judge(file: string, id: ts.Identifier, rule: Rule): string | null {
  const forms = rule.where[file];
  if (forms === undefined) return `${kindOf(id)} outside ${Object.keys(rule.where).join(", ")}`;
  if (forms.includes("defines")) return null;
  const parent = id.parent;
  if (forms.includes("declaration") && ts.isFunctionDeclaration(parent) && parent.name === id) return null;
  if (forms.includes("call") && ts.isCallExpression(parent) && parent.expression === id) return null;
  if (forms.includes("method") && kindOf(id) === "method call") return null;
  if (forms.includes("import") && ts.isImportSpecifier(parent) && parent.propertyName === undefined) {
    const module = parent.parent.parent.parent.moduleSpecifier;
    if (ts.isStringLiteral(module) && resolve(file, module.text) === rule.from) return null;
    return `import from ${ts.isStringLiteral(module) ? module.text : "?"}, not ${rule.from}`;
  }
  if (forms.includes("guarded") || forms.includes("guarded-store")) {
    if (ts.isImportSpecifier(parent) || ts.isExportSpecifier(parent) || ts.isBindingElement(parent) || ts.isVariableDeclaration(parent)) {
      return kindOf(id);
    }
    return unguarded(id, forms.includes("guarded-store"));
  }
  return kindOf(id);
}

export interface Scan {
  /** `file:line name: why`, for each reference that breaks its rule. */
  violations: string[];
  /** `name form` for each reference in a guarded form, the positive control. */
  guarded: string[];
  /** Function declarations named guarded: a second would pass as the guard. */
  guards: number;
}

/** `text` with numeric character entities decoded, as a JSX attribute reads them. */
const decodeEntities = (text: string) =>
  text.replace(/&#(?:x([0-9a-f]+)|([0-9]+));/gi, (entity, hex: string | undefined, decimal: string | undefined) => {
    const code = hex !== undefined ? Number.parseInt(hex, 16) : Number(decimal);
    return code <= 0x10ffff ? String.fromCodePoint(code) : entity;
  });

/**
 * A string's value as the program sees it. TypeScript cooks escapes in node.text,
 * but leaves a JSX attribute's entities as written; numeric ones can spell any
 * letter (named entities spell no letter or digit).
 */
function cooked(node: ts.StringLiteralLike): string {
  return ts.isJsxAttribute(node.parent) ? decodeEntities(node.text) : node.text;
}

export function scan(file: string, text: string): Scan {
  const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, file.endsWith("x") ? ts.ScriptKind.TSX : ts.ScriptKind.TS);
  const violations: string[] = [];
  const guarded: string[] = [];
  let guards = 0;
  const where = (node: ts.Node) => `${file}:${source.getLineAndCharacterOfPosition(node.getStart()).line + 1}`;
  const whole = (node: ts.Node, how: string, specifier: string) => {
    const target = resolve(file, specifier);
    if (target !== null && WHOLE_IMPORT_FORBIDDEN.has(target)) violations.push(`${where(node)} ${target}: ${how}`);
  };

  const visit = (node: ts.Node) => {
    if (ts.isFunctionDeclaration(node) && node.name?.text === "guarded") guards += 1;
    if (ts.isIdentifier(node) && Object.hasOwn(RULES, node.text) && covers(RULES[node.text]!, file)) {
      const why = judge(file, node, RULES[node.text]!);
      if (why !== null) violations.push(`${where(node)} ${node.text}: ${why}`);
      else if (RULES[node.text]!.where[file]?.some((form) => form === "guarded" || form === "guarded-store") && !ts.isImportSpecifier(node.parent)) {
        guarded.push(`${node.text} guarded`);
      }
    } else if (ts.isStringLiteralLike(node) && Object.hasOwn(RULES, cooked(node)) && covers(RULES[cooked(node)]!, file)) {
      if (RULES[cooked(node)]!.where[file]?.includes("defines") !== true) violations.push(`${where(node)} ${cooked(node)}: named by a string`);
    } else if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier)) {
      const bindings = node.importClause?.namedBindings;
      if (bindings !== undefined && ts.isNamespaceImport(bindings)) whole(node, "namespace import", node.moduleSpecifier.text);
      if (node.importClause?.name !== undefined) whole(node, "default import", node.moduleSpecifier.text);
    } else if (ts.isExportDeclaration(node) && node.moduleSpecifier !== undefined && ts.isStringLiteral(node.moduleSpecifier)) {
      if (node.exportClause === undefined || ts.isNamespaceExport(node.exportClause)) whole(node, "export *", node.moduleSpecifier.text);
    } else if (ts.isImportEqualsDeclaration(node) && ts.isExternalModuleReference(node.moduleReference)) {
      const expression = node.moduleReference.expression;
      if (ts.isStringLiteral(expression)) whole(node, "import = require", expression.text);
    } else if (ts.isCallExpression(node)) {
      const [argument] = node.arguments;
      const dynamic = node.expression.kind === ts.SyntaxKind.ImportKeyword;
      const required = ts.isIdentifier(node.expression) && node.expression.text === "require";
      if ((dynamic || required) && argument !== undefined && ts.isStringLiteralLike(argument)) whole(node, dynamic ? "import()" : "require", argument.text);
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return { violations, guarded, guards };
}

/**
 * `text` with every backslash escape cooked as a string cooks it, in one pass
 * from the left: \u{…}, \uXXXX, \xXX and octal escapes become the character
 * they spell, an escaped ordinary character drops its backslash, and a line
 * continuation joins the line ("fold\Plain" and "\x66oldPlain" are
 * foldPlain). Identifiers read \u escapes the same way.
 */
function cookEscapes(text: string): string {
  return text.replace(
    /\\(u\{([0-9a-f]+)\}|u([0-9a-f]{4})|x([0-9a-f]{2})|([0-3][0-7]{0,2}|[4-7][0-7]?)|\r\n|[\s\S])/gi,
    (escape, body: string, braced?: string, unicode?: string, hex?: string, octal?: string) => {
      const code = octal !== undefined ? Number.parseInt(octal, 8) : Number.parseInt(braced ?? unicode ?? hex ?? "", 16);
      if (!Number.isNaN(code)) return code <= 0x10ffff ? String.fromCodePoint(code) : escape;
      return /^[\r\n\u2028\u2029]/.test(body) ? "" : body;
    },
  );
}

/**
 * Whether `text` (of `file`) can hold a finding: a name whose rule covers the
 * file, or a relative module specifier whose last segment is run or commit
 * (the only ones resolve() maps to the run and commit modules), matched on the text as written, as
 * strings cook it (cookEscapes) and with JSX entities decoded. Only such
 * files are parsed; the rest of the tree cannot break a rule, and parsing
 * all of it was most of this file's time. Decoding everywhere, not only
 * inside strings, can only find more. This assumes code that compiles: a
 * specifier that only resolve() normalizes ("./run/.") or a parse error is
 * not a finding the build would let through.
 */
export function mayMatter(file: string, text: string): boolean {
  const cooked = cookEscapes(text);
  const names = Object.keys(RULES).filter((name) => covers(RULES[name]!, file));
  // Each reading on its own: a line ending in a backslash outside a string (a
  // comment) joins nothing, and the joined text would hide the next line.
  if (names.length > 0 && new RegExp(`\\b(?:${names.join("|")})\\b`).test(`${text}\n${cooked}\n${decodeEntities(text)}`)) return true;
  return /["'`]\.[^"'`\n]*\/(?:run|commit)(?:\.[cm]?[jt]s)?["'`]/.test(cooked);
}

function sourceFiles(dir = ROOT): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    if (SKIP.has(entry.name)) return [];
    const path = posix.join(dir, entry.name);
    if (entry.isDirectory()) return sourceFiles(path);
    return /\.(ts|tsx|mts|cts)$/.test(entry.name) && !/\.test\.tsx?$/.test(entry.name) ? [posix.relative(ROOT, path)] : [];
  });
}

/** The tree, walked and read once for every test here: each file, and its scan when its text may matter. */
let tree: Array<{ file: string; result: Scan | null }> | null = null;
const scannedTree = () =>
  (tree ??= sourceFiles().map((file) => {
    const text = readFileSync(posix.join(ROOT, file), "utf8");
    return { file, result: mayMatter(file, text) ? scan(file, text) : null };
  }));

describe("theme sync's commit paths, on the syntax tree", () => {
  it("every commit goes through the commit step, and the service commits (runs and edits) only through its guard", () => {
    const results = scannedTree().flatMap(({ file, result }) => (result === null ? [] : [{ file, ...result }]));
    expect(results.flatMap((result) => result.violations)).toEqual([]);
    // Not vacuous: the service's guard holds each committing call.
    const service = results.find((result) => result.file === SERVICE)!;
    expect([...new Set(service.guarded)].sort()).toEqual(["commitFailure guarded", "executeRun guarded", "transact guarded"]);
    // One guard: a second declaration under the same name would pass as the guard.
    expect(service.guards).toBe(1);
  });

  it("the table names files that exist", () => {
    const files = scannedTree().map((entry) => entry.file);
    for (const rule of Object.values(RULES)) for (const file of Object.keys(rule.where)) expect(files, file).toContain(file);
    for (const file of TEST_SUPPORT) expect(files, file).toContain(file);
  });

  const GOOD_SERVICE = [
    'import { commitFailure, executeRun, type RunDeps } from "./run";',
    "async function guarded(s, work, failed) { return work(d); }",
    "guarded(signals, (deps) => executeRun(deps, input), failed);",
    "guarded(signals, async (deps) => commitFailure(deps, input, failure), failed);",
    "guarded(signals, (deps) => { const done = deps.store.transact(body); return done.value; }, failed);",
  ].join("\n");

  it("counts the guard's declarations, so a second one is seen", () => {
    expect(scan(SERVICE, GOOD_SERVICE).guards).toBe(1);
    expect(scan(SERVICE, `${GOOD_SERVICE}\nfunction guarded(s, work) { return work(d); }`).guards).toBe(2);
  });

  // Each row is a mutant the scan must catch (or a form it must accept): the
  // file it is written in, its text, and the findings.
  it.each([
    ["the service's own forms", SERVICE, GOOD_SERVICE, []],
    ["alias of the run entry", SERVICE, 'import { executeRun } from "./run";\nconst go = executeRun;\ngo(d, i);', [`${SERVICE}:2 executeRun: reference`]],
    [
      "alias called inside the guard",
      SERVICE,
      'import { executeRun } from "./run";\nconst go = executeRun;\nguarded(s, (deps) => go(deps, i), f);',
      [`${SERVICE}:2 executeRun: reference`],
    ],
    ["renamed import", SERVICE, 'import { executeRun as go } from "./run";\ngo(d, i);', [`${SERVICE}:1 executeRun: renamed import`]],
    ["re-export from the service", SERVICE, 'export { executeRun } from "./run";', [`${SERVICE}:1 executeRun: export`]],
    ["re-export under another name from the run module", RUN, "export async function executeRun() {}\nexport { executeRun as go };", [`${RUN}:2 executeRun: export`]],
    ["alias in the run module", RUN, "export function commitFailure() {}\nexport const fail = commitFailure;", [`${RUN}:2 commitFailure: reference`]],
    [
      "import into another file",
      "features/theme-sync/sneak.ts",
      'import { commitFailure } from "./run";\ncommitFailure(d, i, f);',
      [
        "features/theme-sync/sneak.ts:1 commitFailure: import outside features/theme-sync/run.ts, features/theme-sync/service.ts",
        "features/theme-sync/sneak.ts:2 commitFailure: call outside features/theme-sync/run.ts, features/theme-sync/service.ts",
      ],
    ],
    ["re-export from an index", "features/theme-sync/index.ts", 'export * from "./run";', [`features/theme-sync/index.ts:1 ${RUN}: export *`]],
    [
      "namespace import",
      SERVICE,
      'import * as run from "./run";\nguarded(s, (deps) => run.executeRun(deps, i), f);',
      [`${SERVICE}:1 ${RUN}: namespace import`, `${SERVICE}:2 executeRun: is not called directly`],
    ],
    ["dynamic import", SERVICE, 'const run = await import("./run");', [`${SERVICE}:1 ${RUN}: import()`]],
    ["require", "features/theme-sync/sneak.ts", 'const commit = require("./commit");', [`features/theme-sync/sneak.ts:1 ${COMMIT}: require`]],
    ["named by a string", SERVICE, 'run["executeRun"](d, i);', [`${SERVICE}:1 executeRun: named by a string`]],
    ["called outside the guard", SERVICE, "executeRun(d, i);", [`${SERVICE}:1 executeRun: is called outside the commit guard`]],
    [
      "deps of its own",
      SERVICE,
      "guarded(s, (deps) => executeRun({ ...baseDeps, onCommitted: () => {} }, i), f);",
      [`${SERVICE}:1 executeRun: is called with deps other than the guard's (deps)`],
    ],
    [
      "a closure that outlives the guard",
      SERVICE,
      "guarded(s, (deps) => { later = () => executeRun(deps, i); return x; }, f);",
      [`${SERVICE}:1 executeRun: is called in a function nested in the guard's work`],
    ],
    ["an alias spelled with an escape", SERVICE, "const go = \\u0065xecuteRun;", [`${SERVICE}:1 executeRun: reference`]],
    ["an alias spelled with a braced escape", SERVICE, "const go = \\u{65}xecuteRun;", [`${SERVICE}:1 executeRun: reference`]],
    ["a name with a unicode escape in a string", "features/chat/server.ts", 'store["fold\\u0050lain"](x);', ["features/chat/server.ts:1 foldPlain: named by a string"]],
    ["a name with a three-digit octal escape at the end", "features/chat/server.ts", 'store["foldPlai\\156"](x);', ["features/chat/server.ts:1 foldPlain: named by a string"]],
    ["a run module spelled with a hex escape", SERVICE, 'import * as r from "./\\x72un";', [`${SERVICE}:1 ${RUN}: namespace import`]],
    // Strings as the scan reads them, cooked: an escaped ordinary letter, a
    // line continuation (LF, CRLF, U+2028), \x and octal escapes, and an
    // entity in a JSX attribute all spell the bare name.
    ["a store operation by string, a letter escaped", "features/chat/server.ts", 'store["fold\\Plain"](x);', ["features/chat/server.ts:1 foldPlain: named by a string"]],
    ["the commit step by string, a letter escaped", "features/theme-sync/sneak.ts", 'const step = "commit\\Step";', ["features/theme-sync/sneak.ts:1 commitStep: named by a string"]],
    ["a name split by a line continuation", "features/chat/server.ts", 'store["fold\\\nPlain"](x);', ["features/chat/server.ts:1 foldPlain: named by a string"]],
    ["a name split by a CRLF continuation", "features/chat/server.ts", 'store["fold\\\r\nPlain"](x);', ["features/chat/server.ts:1 foldPlain: named by a string"]],
    ["a name split by a U+2028 continuation", "features/chat/server.ts", 'store["fold\\\u2028Plain"](x);', ["features/chat/server.ts:1 foldPlain: named by a string"]],
    ["a name with a hex escape", "features/chat/server.ts", 'store["\\x66oldPlain"](x);', ["features/chat/server.ts:1 foldPlain: named by a string"]],
    ["a name with an octal escape", "features/chat/server.ts", 'store["\\146oldPlain"](x);', ["features/chat/server.ts:1 foldPlain: named by a string"]],
    ["a template literal, a letter escaped", "features/chat/server.ts", "store[`fold\\Plain`](x);", ["features/chat/server.ts:1 foldPlain: named by a string"]],
    // A comment ending in a backslash joins nothing: the next line is code.
    ["a call after a comment ending in a backslash", "features/chat/server.ts", '// see C:\\dir\\\nfoldPlain(s);', ["features/chat/server.ts:2 foldPlain: call outside features/appearance/store.ts, features/theme-sync/commit.ts"]],
    ["the same with CRLF", "features/chat/server.ts", '// see C:\\dir\\\r\nfoldPlain(s);', ["features/chat/server.ts:2 foldPlain: call outside features/appearance/store.ts, features/theme-sync/commit.ts"]],
    ["the same with U+2028", "features/chat/server.ts", '// see C:\\dir\\\u2028foldPlain(s);', ["features/chat/server.ts:2 foldPlain: call outside features/appearance/store.ts, features/theme-sync/commit.ts"]],
    // The raw and cooked texts are matched apart: glued, a word character at either end would hide the name.
    ["a name at the very end, after a comment ending in a backslash", "features/chat/server.ts", 'a //x\\\nfoldPlain', ["features/chat/server.ts:2 foldPlain: reference outside features/appearance/store.ts, features/theme-sync/commit.ts"]],
    ["a run entry after a comment ending in a backslash", SERVICE, '// x\\\nexecuteRun(d, i);', [`${SERVICE}:2 executeRun: is called outside the commit guard`]],
    ["a JSX attribute with an entity", "features/chat/view.tsx", 'const a = <b op="fold&#80;lain" />;', ["features/chat/view.tsx:1 foldPlain: named by a string"]],
    ["a JSX attribute with a hex entity", "features/chat/view.tsx", 'const a = <b op="&#x66;oldPlain" />;', ["features/chat/view.tsx:1 foldPlain: named by a string"]],
    ["a computed key", "features/theme-sync/sneak.ts", 'const o = { ["exe\\cuteRun"]: go };', ["features/theme-sync/sneak.ts:1 executeRun: named by a string"]],
    ["a computed key destructured", "features/chat/server.ts", 'const { ["publish\\Preset"]: p } = store;', ["features/chat/server.ts:1 publishPreset: named by a string"]],
    ["an import specifier by string", SERVICE, 'import { "execute\\Run" as go } from "./run";', [`${SERVICE}:1 executeRun: named by a string`]],
    ["an export specifier by string", "features/theme-sync/index.ts", 'export { "commit\\Failure" as fail } from "./run";', ["features/theme-sync/index.ts:1 commitFailure: named by a string"]],
    ["a namespace import, a letter escaped", SERVICE, 'import * as c from "./c\\ommit";', [`${SERVICE}:1 ${COMMIT}: namespace import`]],
    ["export * split by a line continuation", "features/theme-sync/index.ts", 'export * from "./ru\\\nn";', [`features/theme-sync/index.ts:1 ${RUN}: export *`]],
    ["a namespace import with an extension", SERVICE, 'import * as r from "./run.js";', [`${SERVICE}:1 ${RUN}: namespace import`]],
    ["export * from another directory", "features/chat/index.ts", 'export * from "../theme-sync/commit";', [`features/chat/index.ts:1 ${COMMIT}: export *`]],
    ["require, a letter escaped", "features/theme-sync/sneak.ts", 'const c = require("./c\\ommit");', [`features/theme-sync/sneak.ts:1 ${COMMIT}: require`]],
    ["require of a template literal", "features/theme-sync/sneak.ts", "const c = require(`./commit`);", [`features/theme-sync/sneak.ts:1 ${COMMIT}: require`]],
    ["import() of a template literal, a letter escaped", SERVICE, "const c = await import(`./co\\mmit`);", [`${SERVICE}:1 ${COMMIT}: import()`]],
    ["a stand-in guard", SERVICE, "const guarded = (s, w) => w(d);\nguarded(s, (deps) => executeRun(deps, i), f);", [`${SERVICE}:1 guarded: variable`]],
    ["the guard passed around", SERVICE, "const g = guarded;", [`${SERVICE}:1 guarded: reference`]],
    ["a store operation destructured", "features/chat/server.ts", "const { publishPreset } = store;", ["features/chat/server.ts:1 publishPreset: destructured binding outside features/appearance/store.ts, features/theme-sync/commit.ts"]],
    ["a store operation bound", COMMIT, "const fold = store.foldPlain.bind(store);", [`${COMMIT}:1 foldPlain: property reference`]],
    ["a store operation by string", COMMIT, 'store["failActivation"](input);', [`${COMMIT}:1 failActivation: named by a string`]],
    ["the commit step's store call", COMMIT, "store.publishPreset(input, project);", []],
    ["the commit step renamed", RUN, 'import { commitStep as step } from "./commit";', [`${RUN}:1 commitStep: renamed import`]],
    ["the commit step from elsewhere", "features/theme-sync/sneak.ts", "commitStep(d, op);", ["features/theme-sync/sneak.ts:1 commitStep: call outside features/theme-sync/commit.ts, features/theme-sync/run.ts"]],
    ["an edit outside the guard", "features/theme-sync/server.ts", "store.transact((tx) => tx.write(x));", ["features/theme-sync/server.ts:1 transact: method call outside features/theme-sync/service.ts"]],
    ["an edit on another store in the guard", SERVICE, "guarded(s, (deps) => store.transact(b), f);", [`${SERVICE}:1 transact: is called with deps other than the guard's (deps)`]],
    ["an edit outside theme sync (out of scope)", "features/background/server.ts", "store.transact((tx) => tx.write(x));", []],
    ["test support (out of scope)", "features/theme-sync/harness.ts", "store.transact((tx) => tx.write(x));", []],
  ] as const)("%s", (_name, file, text, expected) => {
    expect(scan(file, text).violations).toEqual(expected);
    // The prefilter never skips a text with a finding.
    if (expected.length > 0) expect(mayMatter(file, text)).toBe(true);
  });

  // Escapes that spell no rule's name or module do not send a file to the parser.
  it.each([
    ["a regex with unicode and hex escapes", "features/chat/server.ts", "const line = /[\\u2028\\u2029\\x00-\\x1f]/;"],
    ["a string with octal and braced escapes", "features/chat/server.ts", 'const nul = "\\0\\u{1F600}";'],
    ["a JSX attribute with an entity", "features/chat/view.tsx", 'const a = <b title="&#169; 2026" />;'],
    ["an escaped backslash before a u", "features/chat/server.ts", 'const path = "C:\\\\u0066oldPlain";'],
    ["strings ending in run or commit that name no relative module", "features/chat/server.ts", 'const a = ["dry-run", "genui.import.commit", `vitest run`, "run"];'],
    ["run and commit between strings", "features/chat/server.ts", 'const a = "x" + y;\nconst run = 1; z("commit");'],
  ] as const)("skips %s", (_name, file, text) => {
    expect(scan(file, text).violations).toEqual([]);
    expect(mayMatter(file, text)).toBe(false);
  });
});
