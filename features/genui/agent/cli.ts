// `bb genui-next genui check FILE` and `genui examples ID…`: the genui_check
// and genui_examples tools' answers, for the person at the command line.
// Server only.
//
// Each makes the tools' one read (readAgentView) and answers from the same
// core: check() and examplesOf(), written by the same text writers, so the
// human output is exactly the tool's text. --json gives the core's result
// whole: the tools cut their text to TOOL_TEXT_MAX bytes, JSON lists every
// diagnostic and every example asked for.
//
// There is no agent gate: the person runs these, not an agent, so they
// answer on a fresh install too. `genui check` takes the current rev unless
// --rev names one (a rev from an earlier lookup); it reads FILE inside the
// CLI's working directory, as `library import` does.
//
// Exit 0: ok. Exit 1: a check with diagnostics (the answer on stdout), or a
// refusal with a stable code and a hint. Exit 2: a usage error.
import { cliCommand, PluginCliError, type PluginCliCommand } from "@get-bb/plugin-sdk";
import { openPackageFile, PackageFileError } from "../../shared/package-file";
import { check, checkAnswerOf, orderedDiagnostics, REV_MAX, SOURCE_MAX, STALE_MESSAGE, unavailableMessage } from "./check";
import { allUnknown, examplesAnswerOf, examplesOf, unknownLines } from "./examples";
import { examplesParameters, readAgentView, type GenuiToolDeps } from "./tools";

const USAGE_EXIT = 2;
const json = { type: "boolean" as const, description: "Emit machine-readable JSON" };

const refuse = (code: string, message: string, hint?: string): never => {
  throw new PluginCliError(message, { code, exitCode: 1, ...(hint === undefined ? {} : { hint }) });
};
const usage = (message: string): never => {
  throw new PluginCliError(message, { code: "usage", exitCode: USAGE_EXIT });
};

/** FILE's text, read inside `cwd`; a source genui_check would take, or a refusal. */
async function readSource(cwd: string | undefined, path: string): Promise<string> {
  if (cwd === undefined || cwd === "") return refuse("file_unreadable", "This command has no working directory, so it cannot read a file.");
  let bytes: Buffer;
  try {
    // A source of SOURCE_MAX code units is at most three bytes each in UTF-8.
    const file = await openPackageFile(cwd, path, { maxBytes: SOURCE_MAX * 3, place: "the working directory" });
    try {
      bytes = await file.read();
    } finally {
      await file.close();
    }
  } catch (error) {
    if (!(error instanceof PackageFileError)) throw error;
    if (error.code === "too_large") return refuse("source_too_large", `${path} is longer than a check takes (${SOURCE_MAX} characters).`);
    return refuse("file_unreadable", error.message, "Name a file inside the current directory.");
  }
  // An editor's byte-order mark is not part of the fence body.
  const text = bytes.toString("utf8");
  const source = text.startsWith("\uFEFF") ? text.slice(1) : text;
  if (source.length > SOURCE_MAX) return refuse("source_too_large", `${path} is longer than a check takes (${SOURCE_MAX} characters).`);
  return source;
}

export function agentToolCommands(deps: Pick<GenuiToolDeps, "read" | "issues">): Record<string, PluginCliCommand> {
  return {
    "genui check": cliCommand({
      summary: "Check fence source as genui_check does: whether a fence would render it",
      positionals: [{ name: "file", description: "The fence body, without the backtick lines; relative to the current directory", required: true }],
      options: {
        rev: { type: "string" as const, description: "Check against this rev (from an earlier lookup) instead of the current one" },
        json,
      },
      run: async (input, context) => {
        const rev = input.options.rev;
        if (rev !== undefined && (rev === "" || rev.length > REV_MAX)) usage(`--rev takes a rev of 1 to ${REV_MAX} characters.`);
        const source = await readSource(context.cwd, input.positionals.file as string);
        const view = readAgentView(deps);
        const result = check(view.context, view.pool, source, rev ?? view.context.rev);
        if (result.kind === "stale") return refuse("check_stale", STALE_MESSAGE, `The current rev is ${view.context.rev}. Run without --rev to check against it.`);
        if (result.kind === "unavailable") return refuse("check_unavailable", unavailableMessage(result), `The list's issue is ${result.code}: see genui library list.`);
        const exitCode = result.kind === "ok" ? 0 : 1;
        if (!input.options.json) return { exitCode, stdout: checkAnswerOf(view.context, result).text };
        const shown =
          result.kind === "ok"
            ? { code: "ok", rev: view.context.rev, root: result.root, uses: result.uses }
            : (() => {
                const diagnostics = orderedDiagnostics(result.diagnostics);
                return { code: "diagnostics", rev: view.context.rev, count: diagnostics.length, diagnostics };
              })();
        return { exitCode, stdout: JSON.stringify(shown) };
      },
    }),

    "genui examples": cliCommand({
      summary: "Print components' own examples as fence source, as genui_examples does",
      positionals: [{ name: "ids", description: "One to five aliases or contract IDs", required: true, variadic: true }],
      options: {
        max: { type: "string" as const, description: "Examples per component, 1 to 4 (default 2)" },
        json,
      },
      run: async (input) => {
        const max = input.options.max === undefined ? undefined : /^\d+$/.test(input.options.max) ? Number(input.options.max) : Number.NaN;
        const parsed = examplesParameters.safeParse({ ids: input.positionals.ids, ...(max === undefined ? {} : { max }) });
        if (!parsed.success) return usage("Name one to five components, and --max from 1 to 4.");
        const view = readAgentView(deps);
        const items = examplesOf(view.pool, parsed.data.ids, parsed.data.max ?? 2);
        if (allUnknown(items)) return refuse("examples_unknown", unknownLines(items).join("\n"), "genui component list shows the components there are.");
        return { exitCode: 0, stdout: input.options.json ? JSON.stringify({ code: "ok", rev: view.context.rev, items }) : examplesAnswerOf(view.context, items).text };
      },
    }),
  };
}
