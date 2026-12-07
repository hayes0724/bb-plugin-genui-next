// The module references of the repo's source files, read once per test run
// and shared by the tests that follow the import graph
// (features/test-limits.test.ts, features/genui/fence/agent-free.test.ts).
// Following a graph again and again (per test file, per criterion, per
// entry) re-read, re-parsed and re-resolved the same files, and on a busy
// host that outlasted the tests' limits. Here each file is read and
// resolved once, and parsed at most once.
//
// Two readings, each cached:
// - moduleRefs: every module a file names, types included, from TypeScript's
//   import scanner (preProcessFile), which is cheap and needs no parse:
//   static imports and re-exports, `import()` and `require()` calls,
//   `typeof import()` types and module augmentations. Comments and strings
//   are not references.
// - runtimeLocals: the local files a bundle keeps. This needs the syntax
//   tree, to tell type-only imports (erased) from the rest, so files are
//   parsed only when a test asks for it.
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";

export const ROOT = fileURLToPath(new URL("../", import.meta.url));

export interface ModuleRef {
  specifier: string;
  /** The local source file it resolves to, as tsc resolves it; null for a package or an unresolved specifier. */
  local: string | null;
}

/** The repo's compiler options, so specifiers resolve as tsc resolves them (.js specifiers, directory indexes, paths). */
const COMPILER_OPTIONS = (() => {
  const path = join(ROOT, "tsconfig.json");
  const { config: json, error } = ts.readConfigFile(path, ts.sys.readFile);
  if (error !== undefined) throw new Error(ts.flattenDiagnosticMessageText(error.messageText, "\n"));
  return ts.parseJsonConfigFileContent(json, ts.sys, ROOT, undefined, path).options;
})();
const RESOLUTION_CACHE = ts.createModuleResolutionCache(ROOT, (name) => name, COMPILER_OPTIONS);

/** The local source file `specifier` resolves to from `from`, or null for a package or an unresolved import. */
export function resolveLocal(from: string, specifier: string): string | null {
  const resolved = ts.resolveModuleName(specifier, from, COMPILER_OPTIONS, ts.sys, RESOLUTION_CACHE).resolvedModule;
  if (resolved === undefined || resolved.isExternalLibraryImport) return null;
  return resolve(resolved.resolvedFileName);
}

const TEXT = new Map<string, string>();
const REFS = new Map<string, readonly ModuleRef[]>();
const RUNTIME = new Map<string, readonly string[]>();

/** Reads `key` from `cache`, computing it once. */
function once<V>(cache: Map<string, V>, key: string, compute: () => V): V {
  if (!cache.has(key)) cache.set(key, compute());
  return cache.get(key)!;
}

const text = (file: string) => once(TEXT, file, () => readFileSync(file, "utf8"));

/** Every module `file` names, type-only references included. */
export function moduleRefs(file: string): readonly ModuleRef[] {
  return once(REFS, file, () =>
    ts.preProcessFile(text(file), true, true).importedFiles.map(({ fileName }) => ({ specifier: fileName, local: resolveLocal(file, fileName) })),
  );
}

/** Whether an import declaration brings in only types: `import type …`, or named imports that are each `type`. */
function onlyTypes(node: ts.ImportDeclaration): boolean {
  const clause = node.importClause;
  if (clause === undefined) return false;
  if (clause.isTypeOnly) return true;
  const bindings = clause.namedBindings;
  return clause.name === undefined && bindings !== undefined && ts.isNamedImports(bindings) && bindings.elements.length > 0 && bindings.elements.every((e) => e.isTypeOnly);
}

/** A call that loads a module by name: `import("x")` or `require("x")`. */
function loadedBy(node: ts.Node): string | null {
  if (!ts.isCallExpression(node)) return null;
  const [argument] = node.arguments;
  if (argument === undefined || !ts.isStringLiteralLike(argument)) return null;
  const dynamic = node.expression.kind === ts.SyntaxKind.ImportKeyword;
  const required = ts.isIdentifier(node.expression) && node.expression.text === "require";
  return dynamic || required ? argument.text : null;
}

/** Calls are looked for only in files whose text could hold one. */
const MAY_LOAD = /\b(import|require)\s*\(/;

/**
 * The local files a bundle built from `file` loads directly: its static
 * imports and re-exports other than type-only ones, `import x = require()`,
 * and `import()` or `require()` calls with a string argument.
 */
export function runtimeLocals(file: string): readonly string[] {
  return once(RUNTIME, file, () => {
    const source = ts.createSourceFile(file, text(file), ts.ScriptTarget.Latest, false);
    const specifiers: string[] = [];
    for (const statement of source.statements) {
      if (ts.isImportDeclaration(statement) && ts.isStringLiteral(statement.moduleSpecifier)) {
        if (!onlyTypes(statement)) specifiers.push(statement.moduleSpecifier.text);
      } else if (ts.isExportDeclaration(statement) && statement.moduleSpecifier !== undefined && ts.isStringLiteral(statement.moduleSpecifier)) {
        if (!statement.isTypeOnly) specifiers.push(statement.moduleSpecifier.text);
      } else if (ts.isImportEqualsDeclaration(statement) && ts.isExternalModuleReference(statement.moduleReference) && ts.isStringLiteral(statement.moduleReference.expression)) {
        if (!statement.isTypeOnly) specifiers.push(statement.moduleReference.expression.text);
      }
    }
    if (MAY_LOAD.test(source.text)) {
      const visit = (node: ts.Node): void => {
        const loaded = loadedBy(node);
        if (loaded !== null) specifiers.push(loaded);
        node.forEachChild(visit);
      };
      source.forEachChild(visit);
    }
    return specifiers.flatMap((specifier) => resolveLocal(file, specifier) ?? []);
  });
}
