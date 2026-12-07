// Step 1 of `npm run paired-build`: builds the committed revision twice, as
// the shell with GenUI omitted and as shell + GenUI, with the host's
// `bb plugin build .`. Node runs this file directly (type stripping), so it
// only starts processes and copies files; paired-build.gate.test.ts checks
// and measures what it leaves in the output directory.
//
// Output directory: GNX_PAIRED_OUT, or gnx-paired-build in the system temp
// directory. It holds shell/ and genui/ (each a built tree, dist/ included)
// and run.json (the revision and the host's tool versions).
import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { omitGenui, shellGitignore } from "./paired-build.ts";

const ROOT = fileURLToPath(new URL("../", import.meta.url));
const OUT = resolve(process.env.GNX_PAIRED_OUT ?? join(tmpdir(), "gnx-paired-build"));

const run = (cmd: string, args: string[], cwd = ROOT) => execFileSync(cmd, args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "inherit"] }).trim();

if (run("git", ["status", "--porcelain", "--untracked-files=no"]) !== "") {
  throw new Error("paired-build: commit or set aside tracked changes first; both builds come from HEAD");
}
const revision = run("git", ["rev-parse", "HEAD"]);

rmSync(OUT, { recursive: true, force: true });
const genui = join(OUT, "genui");
const shell = join(OUT, "shell");
for (const tree of [genui, shell]) {
  mkdirSync(tree, { recursive: true });
  execFileSync("sh", ["-c", 'git archive --format=tar "$1" | tar -x -C "$2"', "sh", revision, tree], { cwd: ROOT, stdio: "inherit" });
}

// One install for both trees, from the committed lockfile; .npmrc keeps install scripts off.
run("npm", ["ci", "--prefer-offline", "--no-audit", "--no-fund"], genui);
run("cp", ["-al", join(genui, "node_modules"), join(shell, "node_modules")]);

const registry = join(shell, "features/app.ts");
writeFileSync(registry, omitGenui(readFileSync(registry, "utf8")));
const ignore = join(shell, ".gitignore");
writeFileSync(ignore, shellGitignore(readFileSync(ignore, "utf8")));

for (const tree of [shell, genui]) run("bb", ["plugin", "build", "."], tree);

const sdk = JSON.parse(readFileSync(join(genui, "node_modules/@get-bb/plugin-sdk/package.json"), "utf8")) as { version: string };
writeFileSync(
  join(OUT, "run.json"),
  `${JSON.stringify({ revision, bb: run("bb", ["--version"]), pluginSdk: sdk.version, node: process.version }, null, 2)}\n`,
);
console.log(`paired-build: built ${revision.slice(0, 12)} into ${OUT}`);
