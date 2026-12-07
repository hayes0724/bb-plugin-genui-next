// The release checks from the command line. Node runs this file directly
// (type stripping, Node 22.18 or later). Every private value comes in through
// --policy (policy.ts); this repository holds none.
//
//   node scripts/release/cli.ts sources <dir|tarball> <policy>
//        [--tag <tag>] [--tag-prefix <prefix>] [--range <range>] [--as packed|managed-build|repo]
//   node scripts/release/cli.ts history --repo <dir> <policy> [--ref <ref>]...
//   node scripts/release/cli.ts reproducible --repo <dir> --commit <commit> [--subdir <dir>] --out <dir>
//   node scripts/release/cli.ts compare --a <dir> --a-built-at <path> --b <dir> --b-built-at <path>
// Each takes --json <file> for the full report. <policy> is --policy <file>,
// the same values as repeatable flags (--source, --identity, --deny-file,
// --deny-file-cs, --allow-email, --allow-path <file>:<path>), or both: the
// flags add to the file.
//
// Exit 0: clean. Exit 1: findings (each printed). Exit 2: a usage error, or
// something the check could not read; it never reports clean then.
import { writeFileSync } from "node:fs";
import { parseArgs } from "node:util";
import { readCandidate } from "./candidate.ts";
import { scanHistory } from "./history.ts";
import { loadPolicy, makePolicy, parseAllowPath, readPatternFile, Unreadable, type Policy } from "./policy.ts";
import { compareBuilds, runReproducible, type Comparison } from "./reproducible.ts";
import { AS_MODES, checkSources, type As, type Note } from "./sources.ts";

class Usage extends Error {}

interface Printed {
  readonly findings: readonly { code: string; file: string | null; line?: number; detail: string }[];
  readonly notes: readonly Note[];
}

const where = (file: string | null, line?: number) => (file === null ? "" : ` ${file}${line === undefined ? "" : `:${line}`}`);

function print(command: string, report: Printed): number {
  for (const f of report.findings) console.log(`FAIL ${f.code}${where(f.file, f.line)}: ${f.detail}`);
  for (const n of report.notes) console.log(`note ${n.code}${where(n.file)}: ${n.detail}`);
  console.log(report.findings.length === 0 ? `release ${command}: clean` : `release ${command}: ${report.findings.length} finding${report.findings.length === 1 ? "" : "s"}`);
  return report.findings.length === 0 ? 0 : 1;
}

function comparisonFindings(comparison: Comparison): Printed["findings"] {
  return [
    ...comparison.differ.map((d) => ({ code: "differ", file: d.path, detail: `the builds differ from byte ${d.offset}` })),
    ...comparison.onlyInA.map((path) => ({ code: "only-in-a", file: path, detail: "only the first build has it" })),
    ...comparison.onlyInB.map((path) => ({ code: "only-in-b", file: path, detail: "only the second build has it" })),
    ...comparison.mode.map((m) => ({ code: "mode", file: m.path, detail: `${m.a} against ${m.b}` })),
  ];
}

export function main(argv: readonly string[]): number {
  const [command, ...rest] = argv;
  const { values, positionals } = parseArgs({
    args: [...rest],
    allowPositionals: true,
    options: {
      policy: { type: "string" },
      tag: { type: "string" },
      "tag-prefix": { type: "string" },
      range: { type: "string" },
      as: { type: "string" },
      repo: { type: "string" },
      ref: { type: "string", multiple: true },
      commit: { type: "string" },
      subdir: { type: "string" },
      out: { type: "string" },
      a: { type: "string" },
      "a-built-at": { type: "string" },
      b: { type: "string" },
      "b-built-at": { type: "string" },
      json: { type: "string" },
      source: { type: "string", multiple: true },
      identity: { type: "string", multiple: true },
      "deny-file": { type: "string", multiple: true },
      "deny-file-cs": { type: "string", multiple: true },
      "allow-email": { type: "string", multiple: true },
      "allow-path": { type: "string", multiple: true },
    },
  });
  const need = (name: keyof typeof values) => {
    const value = values[name];
    if (typeof value !== "string" || value === "") throw new Usage(`${command} needs --${name}`);
    return value;
  };
  /** --policy, with the policy flags added to it. */
  const policy = (): Policy => {
    const flags = ["source", "identity", "deny-file", "deny-file-cs", "allow-email", "allow-path"] as const;
    if (values.policy === undefined && flags.every((flag) => values[flag] === undefined)) throw new Usage(`${command} needs --policy or the policy flags`);
    const base = values.policy === undefined ? makePolicy({}) : loadPolicy(values.policy);
    return makePolicy({
      sources: [...base.sources, ...(values.source ?? [])],
      identities: [...base.identities, ...(values.identity ?? [])],
      deny: [...base.deny, ...(values["deny-file"] ?? []).flatMap((file) => readPatternFile(file, false)), ...(values["deny-file-cs"] ?? []).flatMap((file) => readPatternFile(file, true))],
      allowEmails: [...base.allowEmails, ...(values["allow-email"] ?? [])],
      allowPaths: [...base.allowPaths, ...(values["allow-path"] ?? []).map(parseAllowPath)],
    });
  };
  const save = (report: unknown) => {
    if (values.json !== undefined) writeFileSync(values.json, `${JSON.stringify(report, null, 2)}\n`);
  };

  if (command === "sources") {
    if (positionals.length !== 1) throw new Usage("sources takes one candidate: a package directory or an npm pack tarball");
    const as = (values.as ?? "packed") as As;
    if (!AS_MODES.includes(as)) throw new Usage(`--as is one of ${AS_MODES.join(", ")}`);
    const report = checkSources(readCandidate(positionals[0]!), policy(), { tag: values.tag, tagPrefix: values["tag-prefix"], range: values.range, as });
    save(report);
    for (const a of report.assets) console.log(`asset ${a.path} ${a.bytes} bytes sha256:${a.sha256} licence ${a.licence ?? "(no README row)"}`);
    return print("sources", report);
  }
  if (command === "history") {
    const { identities, deny } = policy();
    const report = scanHistory({ repo: need("repo"), refs: values.ref, identities, deny });
    save(report);
    for (const { ref, oid } of report.scope) console.log(`scope ${ref} ${oid}`);
    const code = print("history", report);
    if (code === 0) console.log(`push only these refs, by name: git push <remote> ${report.scope.map((s) => s.ref).join(" ")}`);
    return code;
  }
  if (command === "reproducible") {
    const report = runReproducible({ repo: need("repo"), commit: need("commit"), subdir: values.subdir, out: need("out") });
    save(report);
    console.log(`built ${report.commit} twice at ${report.builtAt} (${Object.entries(report.versions).map(([k, v]) => `${k} ${v}`).join(", ")})`);
    if (report.comparison.identical) console.log(`identical: ${report.comparison.files} files, digest ${report.comparison.digest}`);
    return print("reproducible", { findings: comparisonFindings(report.comparison), notes: report.pathDependent.map((path) => ({ code: "path-dependent", file: path, detail: "differs when built at another path" })) });
  }
  if (command === "compare") {
    const comparison = compareBuilds({ dir: need("a"), builtAt: need("a-built-at") }, { dir: need("b"), builtAt: need("b-built-at") });
    save(comparison);
    if (comparison.identical) console.log(`identical: ${comparison.files} files, digest ${comparison.digest}`);
    return print("compare", { findings: comparisonFindings(comparison), notes: [] });
  }
  throw new Usage("the commands are sources, history, reproducible and compare");
}

/** main with its errors mapped to exit 2. */
export function run(argv: readonly string[]): number {
  try {
    return main(argv);
  } catch (error) {
    if (error instanceof Usage || error instanceof Unreadable || (error as { code?: string }).code?.startsWith("ERR_PARSE_ARGS")) {
      console.error(`release: ${(error as Error).message}`);
      return 2;
    }
    console.error(`release: stopped: ${(error as Error).stack ?? error}`);
    return 2;
  }
}

if (import.meta.url === `file://${process.argv[1]}`) process.exitCode = run(process.argv.slice(2));
