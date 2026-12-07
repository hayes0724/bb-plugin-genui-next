// @vitest-environment node
//
// A handwritten fence renders whether or not agents may use generative UI
// in its project: nothing the app loads reaches the agent policy, the gate or
// their registration. Followed through relative runtime imports from the
// app's feature registry, the Settings views included; type-only imports are
// erased from the bundle (the app types its RPC calls with the server's
// contract). The server entry is the positive control: it must reach all
// three.
import { existsSync, readFileSync, statSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { describe, expect, it } from "vitest";

const ROOT = fileURLToPath(new URL("../../../", import.meta.url));
const AGENT_ONLY = ["features/genui/agent/policy.ts", "features/genui/agent/gate.ts", "features/genui/agent/register.ts"];

function resolve(from: string, specifier: string): string | null {
  if (!specifier.startsWith(".")) return null;
  const base = join(dirname(from), specifier);
  const found = [base, `${base}.ts`, `${base}.tsx`, join(base, "index.ts"), join(base, "index.tsx")].find((candidate) => existsSync(candidate) && statSync(candidate).isFile());
  return found ?? null;
}

function reachable(entry: string): Set<string> {
  const seen = new Set<string>();
  const queue = [join(ROOT, entry)];
  while (queue.length > 0) {
    const file = queue.pop()!;
    if (seen.has(file)) continue;
    seen.add(file);
    const source = ts.createSourceFile(file, readFileSync(file, "utf8"), ts.ScriptTarget.Latest, true);
    source.forEachChild(function visit(node) {
      const typeOnly =
        (ts.isImportDeclaration(node) && node.importClause?.isTypeOnly === true) ||
        (ts.isImportDeclaration(node) && node.importClause !== undefined && node.importClause.name === undefined && node.importClause.namedBindings !== undefined && ts.isNamedImports(node.importClause.namedBindings) && node.importClause.namedBindings.elements.length > 0 && node.importClause.namedBindings.elements.every((e) => e.isTypeOnly)) ||
        (ts.isExportDeclaration(node) && node.isTypeOnly);
      if (typeOnly) return;
      if ((ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) && node.moduleSpecifier && ts.isStringLiteral(node.moduleSpecifier)) {
        const next = resolve(file, node.moduleSpecifier.text);
        if (next !== null) queue.push(next);
      } else if (ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword && ts.isStringLiteral(node.arguments[0]!)) {
        const next = resolve(file, (node.arguments[0] as ts.StringLiteral).text);
        if (next !== null) queue.push(next);
      }
      node.forEachChild(visit);
    });
  }
  return new Set([...seen].map((file) => relative(ROOT, file)));
}

describe("the fence without the agent policy", () => {
  it("reaches neither the policy, the gate nor their registration from the app's entry", () => {
    const app = reachable("features/app.ts");
    expect(app.has("features/genui/fence/fence.tsx")).toBe(true);
    expect(AGENT_ONLY.filter((file) => app.has(file))).toEqual([]);
  });

  it("reaches all three from the server entry, so the walk follows imports", () => {
    const server = reachable("server.ts");
    expect(AGENT_ONLY.filter((file) => !server.has(file))).toEqual([]);
  });
});
