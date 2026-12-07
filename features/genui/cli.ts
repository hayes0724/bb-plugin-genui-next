// `bb genui-next genui library import`: an explicit import from local files
// or an installed provider, through the same writer as the manager. Server
// only.
//
// Files are resolved against the invoking CLI's working directory; a
// relative path without one is refused. Each is checked to be a regular file
// within the raw text guard before it is read, so nothing large is read.
// The command previews, prints the preview and, unless --dry-run, commits
// exactly what it previewed; a conflict prints the fresh preview and exits
// non-zero without retrying.
import { stat, readFile } from "node:fs/promises";
import { isAbsolute, resolve } from "node:path";
import { cliCommand, type PluginCliCommand, type PluginCliContext } from "@get-bb/plugin-sdk";
import type { CatalogIssue } from "./issues";
import { MAX_FILE_TEXT_BYTES, type Importer, type ImportOutcome, type ImportSource } from "./import";
import type { CatalogPreview } from "./service";

/** Reads each path as a file source, or says why one cannot be read. Never throws. */
export async function readPackFiles(
  paths: readonly string[],
  cwd: string | undefined,
): Promise<{ ok: true; sources: ImportSource[] } | { ok: false; issues: CatalogIssue[] }> {
  const issues: CatalogIssue[] = [];
  const sources: ImportSource[] = [];
  for (const path of paths) {
    const refuse = (message: string, code: CatalogIssue["code"] = "invalid-pack") => void issues.push({ code, path, message });
    if (!isAbsolute(path) && cwd === undefined) {
      refuse(`${path} is relative, and the CLI did not say which directory it ran in; give an absolute path`);
      continue;
    }
    const full = isAbsolute(path) ? path : resolve(cwd!, path);
    let info;
    try {
      info = await stat(full);
    } catch (error) {
      refuse(`${path} cannot be read: ${(error as NodeJS.ErrnoException).code ?? String(error)}`);
      continue;
    }
    if (!info.isFile()) {
      refuse(`${path} is not a file`);
      continue;
    }
    if (info.size > MAX_FILE_TEXT_BYTES) {
      refuse(`${path} is ${info.size} bytes; a pack file may be at most ${MAX_FILE_TEXT_BYTES}`, "too-large");
      continue;
    }
    sources.push({ kind: "file", name: path, text: await readFile(full, "utf8") });
  }
  return issues.length ? { ok: false, issues } : { ok: true, sources };
}

const list = (ids: readonly string[]) => (ids.length === 0 ? "none" : ids.join(", "));
const revision = (n: number | null) => (n === null ? "none" : String(n));

export function describePreview(preview: CatalogPreview): string[] {
  return [
    ...preview.packs.map((step) => `Pack ${step.id}: ${revision(step.from)} → ${revision(step.to)}`),
    `Added (${preview.added.length}): ${list(preview.added)}`,
    `Updated (${preview.updated.length}): ${list(preview.updated)}`,
    `Removed (${preview.removed.length}): ${list(preview.removed)}`,
  ];
}

const describeIssues = (issues: readonly CatalogIssue[]) =>
  issues.map((issue) => `- ${issue.code}${issue.path ? ` at ${issue.path}` : ""}: ${issue.message}`);

function describeOutcome(outcome: ImportOutcome, committed: boolean): string[] {
  if (outcome.ok) {
    if (!committed) return [`Preview at catalog revision ${outcome.revision}:`, ...describePreview(outcome.preview)];
    return outcome.changed ? [`Imported: catalog revision ${outcome.revision}.`] : ["Nothing to import: the catalog already holds these packs."];
  }
  if (outcome.code === "invalid") return ["Not imported:", ...describeIssues(outcome.issues)];
  const why =
    outcome.reason === "source-changed"
      ? `a source changed since the preview (${outcome.sources.join(", ")})`
      : outcome.reason === "revision"
        ? `packs moved since the preview: ${outcome.packs.map((p) => `${p.id} ${revision(p.expected)} → now ${revision(p.actual)}`).join(", ")}`
        : "its effect changed since the preview";
  return [`Not imported: ${why}. Run it again to review the new preview:`, ...describePreview(outcome.preview)];
}

export function importCommand(importer: Importer): PluginCliCommand {
  return cliCommand({
    summary: "Import declarative component packs from JSON files or an installed plugin's packs.get, after a preview",
    positionals: [{ name: "files", description: "Pack JSON files, one pack each; relative to the current directory", variadic: true }],
    options: {
      provider: { type: "string" as const, description: "Import what this installed plugin serves through packs.get, instead of files" },
      "dry-run": { type: "boolean" as const, description: "Show the preview and stop" },
      json: { type: "boolean" as const, description: "Emit machine-readable JSON" },
    },
    run: async (input, ctx: PluginCliContext) => {
      const files = (input.positionals.files as string[] | undefined) ?? [];
      const provider = input.options.provider;
      const emit = (exitCode: number, outcome: unknown, lines: string[]) => ({
        exitCode,
        stdout: input.options.json ? JSON.stringify(outcome) : lines.join("\n"),
      });
      if ((files.length > 0) === (provider !== undefined && provider !== "")) {
        const issue: CatalogIssue = { code: "invalid-pack", message: "Name pack files or --provider <pluginId>, not both and not neither" };
        return emit(2, { ok: false, code: "invalid", issues: [issue] }, describeIssues([issue]));
      }
      let sources: ImportSource[];
      if (provider !== undefined && provider !== "") {
        sources = [{ kind: "provider", pluginId: provider }];
      } else {
        const read = await readPackFiles(files, ctx.cwd);
        if (!read.ok) return emit(1, { ok: false, code: "invalid", issues: read.issues }, ["Not imported:", ...describeIssues(read.issues)]);
        sources = read.sources;
      }
      const shown = await importer.preview(sources);
      if (!shown.ok || input.options["dry-run"]) return emit(shown.ok ? 0 : 1, { preview: shown }, describeOutcome(shown, false));
      const done = await importer.commit({ sources, expected: shown.expected, preview: shown.preview, digests: shown.digests });
      return emit(done.ok ? 0 : 1, { preview: shown, outcome: done }, [...describeOutcome(shown, false), ...describeOutcome(done, true)]);
    },
  });
}
