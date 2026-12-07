// `bb genui-next genui library import`: an explicit import from local files
// or an installed provider, through the same writer as the manager. Server
// only.
//
// Files are read with the theme packages' reader (shared/package-file.ts),
// rooted at the invoking CLI's working directory, as `fonts add --file` does:
// a path, relative or absolute, must resolve inside it; the file is opened
// without following a final symlink, must be a regular file within the raw
// text guard, and its bytes must be exactly those checked, so nothing larger
// is read. The command previews, prints the preview and, unless --preview
// (or its alias --dry-run), commits exactly what it previewed. A refusal or
// a conflict is a PluginCliError: its text, with a conflict's fresh preview,
// goes to stderr, and the command does not retry.
import { PluginCliError, cliCommand, type PluginCliCommand, type PluginCliContext } from "@get-bb/plugin-sdk";
import { openPackageFile, PackageFileError } from "../shared/package-file";
import type { CatalogIssue } from "./issues";
import { MAX_FILE_TEXT_BYTES, type Importer, type ImportOutcome, type ImportSource } from "./import";
import type { CatalogPreview } from "./service";

/** Reads one file inside `cwd` as text, within the raw text guard. Throws PackageFileError. */
async function readInside(cwd: string, path: string): Promise<string> {
  const file = await openPackageFile(cwd, path, { maxBytes: MAX_FILE_TEXT_BYTES, place: "the working directory" });
  try {
    return (await file.read()).toString("utf8");
  } finally {
    await file.close();
  }
}

/** Reads each path as a file source, or says why one cannot be read. Never throws. */
export async function readPackFiles(
  paths: readonly string[],
  cwd: string | undefined,
): Promise<{ ok: true; sources: ImportSource[] } | { ok: false; issues: CatalogIssue[] }> {
  if (cwd === undefined || cwd === "") {
    return { ok: false, issues: [{ code: "invalid-pack", message: "This command has no working directory, so it cannot read a file." }] };
  }
  const issues: CatalogIssue[] = [];
  const sources: ImportSource[] = [];
  for (const path of paths) {
    try {
      sources.push({ kind: "file", name: path, text: await readInside(cwd, path) });
    } catch (error) {
      if (!(error instanceof PackageFileError)) throw error;
      issues.push({ code: error.code === "too_large" ? "too-large" : "invalid-pack", path, message: error.message });
    }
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

const codeOf = (outcome: Exclude<ImportOutcome, { ok: true }>) => (outcome.code === "invalid" ? "import_invalid" : "import_conflict");

export function importCommand(importer: Importer): PluginCliCommand {
  return cliCommand({
    summary: "Import declarative component packs from JSON files or an installed plugin's packs.get, after a preview",
    positionals: [{ name: "files", description: "Pack JSON files, one pack each, inside the current directory", variadic: true }],
    options: {
      provider: { type: "string" as const, description: "Import what this installed plugin serves through packs.get, instead of files" },
      preview: { type: "boolean" as const, aliases: ["dry-run"], description: "Show the preview and stop (alias --dry-run)" },
      json: { type: "boolean" as const, description: "Emit machine-readable JSON" },
    },
    run: async (input, ctx: PluginCliContext) => {
      const files = (input.positionals.files as string[] | undefined) ?? [];
      const provider = input.options.provider;
      const emit = (outcome: unknown, lines: string[]) => ({ exitCode: 0, stdout: input.options.json ? JSON.stringify(outcome) : lines.join("\n") });
      const refuse = (code: string, lines: string[], exitCode = 1): never => {
        throw new PluginCliError(lines.join("\n"), { code, exitCode });
      };
      if ((files.length > 0) === (provider !== undefined && provider !== "")) {
        refuse("invalid_value", ["Name pack files or --provider <pluginId>, not both and not neither."], 2);
      }
      let sources: ImportSource[];
      if (provider !== undefined && provider !== "") {
        sources = [{ kind: "provider", pluginId: provider }];
      } else {
        const read = await readPackFiles(files, ctx.cwd);
        if (!read.ok) return refuse("import_invalid", ["Not imported:", ...describeIssues(read.issues)]);
        sources = read.sources;
      }
      const shown = await importer.preview(sources);
      if (!shown.ok) return refuse(codeOf(shown), describeOutcome(shown, false));
      if (input.options.preview) return emit({ preview: shown }, describeOutcome(shown, false));
      const done = await importer.commit({ sources, expected: shown.expected, preview: shown.preview, digests: shown.digests });
      if (!done.ok) return refuse(codeOf(done), [...describeOutcome(shown, false), ...describeOutcome(done, true)]);
      return emit({ preview: shown, outcome: done }, [...describeOutcome(shown, false), ...describeOutcome(done, true)]);
    },
  });
}
