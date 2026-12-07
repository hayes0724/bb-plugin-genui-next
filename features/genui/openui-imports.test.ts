// Application code may import only these values from the OpenUI packages.
// - Rendering: Renderer, useRenderNode, createLibrary and defineComponent
//   from react-lang, and createStreamingParser from lang-core. useRenderNode
//   reads the Renderer's context, so the fence can render its tree without
//   react-lang's default content wrapper, which writes inline styles.
// - The server's checker: createLibrary and defineComponent from lang-core
//   build the fence's library schema without React (agent/vocabulary.ts).
// - $variables: reactive (a prop a variable binds), useStateField and
//   useIsStreaming (the Slider), useDataSources (the store's values) from
//   react-lang, and evaluateElementProps and isReactiveAssign from
//   lang-core, so the fence evaluates its own tree. They evaluate and read
//   state; none parses, so none reaches lang-core's telemetry.
// The others either pull lang-core's telemetry into the bundle
// (createParser, parse, validate, parseMessage) or are not needed
// (generatePrompt). Type-only imports are erased and allowed. A few test
// files are exempt, each for named values only.
import { readFileSync, readdirSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { describe, expect, it } from "vitest";

const ROOT = fileURLToPath(new URL("../../", import.meta.url));
const SKIP = new Set(["node_modules", "dist", ".git"]);

export const ALLOWED: Readonly<Record<string, readonly string[]>> = {
  "@openuidev/react-lang": ["Renderer", "useRenderNode", "createLibrary", "defineComponent", "reactive", "useStateField", "useIsStreaming", "useDataSources"],
  "@openuidev/lang-core": ["createStreamingParser", "createLibrary", "defineComponent", "evaluateElementProps", "isReactiveAssign"],
};

/** Test files that may import more, and exactly what. */
export const EXEMPT: Readonly<Record<string, Readonly<Record<string, readonly string[]>>>> = {
  // The positive control of the telemetry guard.
  "features/genui/telemetry.test.ts": { "@openuidev/lang-core": ["createParser"] },
  // The scanner's tests compare its statements with lang-core's own split,
  // and evaluate its string joins with lang-core's own expression evaluator.
  "features/genui/fence-scan.test.ts": { "@openuidev/lang-core": ["tokenize", "split", "parseExpression", "evaluate"] },
  "features/genui/fence-scan.property.test.ts": { "@openuidev/lang-core": ["tokenize", "split"] },
};

function sourceFiles(dir = ROOT): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    if (SKIP.has(entry.name)) return [];
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return sourceFiles(path);
    return /\.(ts|tsx|mts|cts|js|mjs)$/.test(entry.name) ? [relative(ROOT, path)] : [];
  });
}

const isOpenUi = (specifier: string) => specifier.startsWith("@openuidev/");

/** Every way `text` reaches an OpenUI package that the allowlist does not permit. */
export function violations(file: string, text: string): string[] {
  const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, file.endsWith("x") ? ts.ScriptKind.TSX : ts.ScriptKind.TS);
  const found: string[] = [];
  const allowed = (specifier: string, name: string) =>
    (ALLOWED[specifier] ?? []).includes(name) || (EXEMPT[file]?.[specifier] ?? []).includes(name);
  const where = (node: ts.Node) => `${file}:${source.getLineAndCharacterOfPosition(node.getStart()).line + 1}`;

  const visit = (node: ts.Node) => {
    if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier) && isOpenUi(node.moduleSpecifier.text)) {
      const specifier = node.moduleSpecifier.text;
      const clause = node.importClause;
      if (clause === undefined) found.push(`${where(node)} side-effect import of ${specifier}`);
      else if (!clause.isTypeOnly) {
        if (clause.name !== undefined) found.push(`${where(node)} default import of ${specifier}`);
        const bindings = clause.namedBindings;
        if (bindings !== undefined && ts.isNamespaceImport(bindings)) found.push(`${where(node)} namespace import of ${specifier}`);
        if (bindings !== undefined && ts.isNamedImports(bindings)) {
          for (const element of bindings.elements) {
            if (element.isTypeOnly) continue;
            const name = (element.propertyName ?? element.name).text;
            if (!allowed(specifier, name)) found.push(`${where(element)} ${name} from ${specifier}`);
          }
        }
      }
    } else if (ts.isExportDeclaration(node) && node.moduleSpecifier !== undefined && ts.isStringLiteral(node.moduleSpecifier)) {
      if (isOpenUi(node.moduleSpecifier.text) && !node.isTypeOnly) found.push(`${where(node)} re-export from ${node.moduleSpecifier.text}`);
    } else if (ts.isImportEqualsDeclaration(node) && ts.isExternalModuleReference(node.moduleReference)) {
      const expression = node.moduleReference.expression;
      if (ts.isStringLiteral(expression) && isOpenUi(expression.text)) found.push(`${where(node)} import = require of ${expression.text}`);
    } else if (ts.isCallExpression(node)) {
      const [argument] = node.arguments;
      const dynamic = node.expression.kind === ts.SyntaxKind.ImportKeyword;
      const required = ts.isIdentifier(node.expression) && node.expression.text === "require";
      if ((dynamic || required) && argument !== undefined && ts.isStringLiteralLike(argument) && isOpenUi(argument.text)) {
        found.push(`${where(node)} ${dynamic ? "import()" : "require"} of ${argument.text}`);
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return found;
}

describe("imports from the OpenUI packages", () => {
  it("are only the allowed values, outside the exempt test files", () => {
    // Only a file that names a package can import it; the rest are not parsed.
    const found = sourceFiles().flatMap((file) => {
      const text = readFileSync(join(ROOT, file), "utf8");
      return text.includes("@openuidev/") ? violations(file, text) : [];
    });
    expect(found).toEqual([]);
  });

  it("lists only exempt files that exist", () => {
    const files = sourceFiles();
    for (const file of Object.keys(EXEMPT)) expect(files, file).toContain(file);
  });

  it.each([
    ['import { Renderer, createLibrary, defineComponent } from "@openuidev/react-lang";', []],
    ['import { createStreamingParser } from "@openuidev/lang-core";', []],
    // The server's checker builds the fence's library schema without React (agent/vocabulary.ts).
    ['import { createLibrary, defineComponent } from "@openuidev/lang-core";', []],
    ['import { generatePrompt } from "@openuidev/lang-core";', ["x.ts:1 generatePrompt from @openuidev/lang-core"]],
    ['import type { ParseResult } from "@openuidev/lang-core";', []],
    ['import { type ParseResult, createStreamingParser } from "@openuidev/lang-core";', []],
    ['import { createParser } from "@openuidev/lang-core";', ["x.ts:1 createParser from @openuidev/lang-core"]],
    ['import { parse as p } from "@openuidev/lang-core";', ["x.ts:1 parse from @openuidev/lang-core"]],
    ['import { Renderer } from "@openuidev/lang-core";', ["x.ts:1 Renderer from @openuidev/lang-core"]],
    ['import * as core from "@openuidev/lang-core";', ["x.ts:1 namespace import of @openuidev/lang-core"]],
    ['import core from "@openuidev/lang-core";', ["x.ts:1 default import of @openuidev/lang-core"]],
    ['import "@openuidev/devtools";', ["x.ts:1 side-effect import of @openuidev/devtools"]],
    ['export { parse } from "@openuidev/lang-core";', ["x.ts:1 re-export from @openuidev/lang-core"]],
    ['const m = await import("@openuidev/lang-core");', ["x.ts:1 import() of @openuidev/lang-core"]],
    ['const m = require("@openuidev/react-lang");', ["x.ts:1 require of @openuidev/react-lang"]],
    ['// import { parse } from "@openuidev/lang-core";', []],
  ] as const)("judges %s", (text, expected) => {
    expect(violations("x.ts", text)).toEqual(expected);
  });

  it("lets an exempt file import only what its exemption names", () => {
    const file = "features/genui/telemetry.test.ts";
    expect(violations(file, 'import { createParser } from "@openuidev/lang-core";')).toEqual([]);
    expect(violations(file, 'import { tokenize } from "@openuidev/lang-core";')).toEqual([`${file}:1 tokenize from @openuidev/lang-core`]);
  });
});
