// The release-source check over this repository's own tree, as a managed Git
// install would fetch it: every tracked file (and, in a working copy, every
// file not yet committed or ignored). Its own fixtures are content here, so
// they must give no source, identity or version finding. It reads the tree
// --as repo: a path under a system prefix (/tmp, /etc, ...) is no finding in
// its own files, and any other local path fails until it is reviewed, listed
// below and in the policy that runs the release, as the one placeholder is.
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
/** The one reviewed placeholder; the path is assembled so this file holds none. */
const PLACEHOLDER = { file: "features/genui/reports/rows.test.ts", path: `/${["srv", "w"].join("/")}` };
const scan = (candidate: Candidate, policy = POLICY) => checkSources(candidate, policy, { as: "repo" });
const lines = (report: ReturnType<typeof scan>) => report.findings.map((f) => `${f.code} ${f.file}: ${f.detail}`);

it("finds nothing in this repository but the reviewed local-path placeholder, which fails without its entry", () => {
  const candidate = tree();
  expect(lines(scan(candidate))).toEqual([`local-path ${PLACEHOLDER.file}: ${PLACEHOLDER.path}`]);

  const allowing = scan(candidate, makePolicy({ ...POLICY, allowPaths: [PLACEHOLDER] }));
  expect(allowing.findings).toEqual([]);
  expect(allowing.notes.filter((n) => n.code === "allowed-path")).toEqual([{ code: "allowed-path", file: PLACEHOLDER.file, detail: `${PLACEHOLDER.path} (allowed: ${PLACEHOLDER.path})` }]);
  expect([...candidate.files.keys()].filter((p) => p.startsWith("scripts/release/fixtures/")).length).toBeGreaterThanOrEqual(9);
});

it("passes a /tmp path in a tracked file, and fails any other local path there", () => {
  const candidate = tree();
  const allowed = makePolicy({ ...POLICY, allowPaths: [PLACEHOLDER] });
  const added = (text: string): Candidate => ({ ...candidate, files: new Map([...candidate.files, ["docs/added.md", Buffer.from(text)]]) });
  expect(scan(added(`Logs go to /${["tmp", "run", "out.log"].join("/")}.\n`), allowed).findings).toEqual([]);
  const other = `/${["mnt", "data", "out.log"].join("/")}`;
  expect(lines(scan(added(`Logs go to ${other}.\n`), allowed))).toEqual([`local-path docs/added.md: ${other}.`]);
});
