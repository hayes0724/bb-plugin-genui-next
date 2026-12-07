// The release-source check over this repository's own tree, as a managed Git
// install would fetch it: every tracked file (and, in a working copy, every
// file not yet committed or ignored). Its own fixtures are content here, so
// they must give no source, identity or version finding, and each reviewed
// local-path placeholder must fail without its allowPaths entry. A new local
// path in a tracked file fails here until it is reviewed: listed below, and in
// the policy that runs the release.
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";
import type { Candidate } from "./candidate.ts";
import { makePolicy, readPatterns } from "./policy.ts";
import { checkSources } from "./sources.ts";

const ROOT = fileURLToPath(new URL("../../", import.meta.url));
const tree = (): Candidate => {
  const paths = execFileSync("git", ["ls-files", "-z", "--cached", "--others", "--exclude-standard"], { cwd: ROOT, encoding: "utf8" }).split("\0").filter(Boolean);
  return { files: new Map(paths.map((path) => [path, readFileSync(`${ROOT}${path}`)])), unsafe: [], skipped: 0 };
};
/** Only reserved placeholders: the real policy lives with whoever runs the release. */
const POLICY = makePolicy({ sources: ["https://registry.npmjs.org/"], deny: readPatterns("placeholder\\.invalid", false) });
/** The reviewed placeholders, each with the lines that hold it; the paths are assembled so this file holds none. */
const PLACEHOLDERS = [
  { file: "features/genui/reports/rows.test.ts", path: `/${["srv", "w"].join("/")}`, lines: 1 },
  { file: "test/browser/reports.test.ts", path: `/${["tmp", "reports.json"].join("/")}`, lines: 4 },
];

it("finds nothing in this repository but the reviewed local-path placeholders, which fail without their entries", () => {
  const candidate = tree();
  const without = checkSources(candidate, POLICY);
  expect(without.findings.map((f) => `${f.code} ${f.file}: ${f.detail}`)).toEqual(PLACEHOLDERS.flatMap(({ file, path, lines }) => Array(lines).fill(`local-path ${file}: ${path}`)));

  const allowing = checkSources(candidate, makePolicy({ ...POLICY, allowPaths: PLACEHOLDERS.map(({ file, path }) => ({ file, path })) }));
  expect(allowing.findings).toEqual([]);
  expect(allowing.notes.filter((n) => n.code === "allowed-path")).toEqual(
    PLACEHOLDERS.flatMap(({ file, path, lines }) => Array(lines).fill({ code: "allowed-path", file, detail: `${path} (allowed: ${path})` })),
  );
  expect([...candidate.files.keys()].filter((p) => p.startsWith("scripts/release/fixtures/")).length).toBeGreaterThanOrEqual(9);
});
