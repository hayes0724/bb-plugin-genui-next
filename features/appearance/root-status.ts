// `bb genui-next status` (spec, command table, root): one status across
// features. It runs each feature's own `<feature> status` command, so every
// part is exactly what that command answers (and each of those reads the
// resolver its RPC reads). The parts are read one after another, so the
// appearance head is read before and after: if a commit landed in between, the
// whole status is read again, up to three times, and `coherent` says whether
// the last attempt saw one head throughout. A part that cannot answer is shown
// as not available and the command still exits 0: the status reports what it
// could read, and each part's own command gives its error. Server only.
import type { PluginCliCommand, PluginCliContext } from "@get-bb/plugin-sdk";
import type { AppearanceStore } from "./store";

const FEATURE_STATUS = /^([a-z][a-z-]*) status$/;
const ATTEMPTS = 3;

export interface RootStatus {
  epoch: string;
  seq: number;
  revision: number;
  /** Whether no appearance commit landed while the parts were read. */
  coherent: boolean;
  /** Each feature's `status --json` answer, by feature; a refusal is kept as `{ error }`. */
  features: Record<string, unknown>;
}

type Part = { ok: true; stdout: string } | { ok: false; error: { code: string; message: string } };

async function runPart(command: PluginCliCommand, json: boolean, ctx: PluginCliContext): Promise<Part> {
  try {
    const result = await command.run({ options: { json }, positionals: {}, passthrough: [], help: "" } as never, ctx);
    if (result.exitCode !== 0) return { ok: false, error: { code: `exit_${result.exitCode}`, message: (result.stderr ?? result.stdout ?? "").trim() } };
    return { ok: true, stdout: result.stdout ?? "" };
  } catch (error) {
    const code = (error as { code?: unknown }).code;
    return { ok: false, error: { code: typeof code === "string" ? code : "failed", message: error instanceof Error ? error.message : String(error) } };
  }
}

/** The feature status commands among `commands`, by feature, in name order. */
export function featureStatusCommands(commands: Readonly<Record<string, PluginCliCommand>>): Array<[string, PluginCliCommand]> {
  return Object.entries(commands)
    .flatMap(([path, command]): Array<[string, PluginCliCommand]> => {
      const match = FEATURE_STATUS.exec(path);
      return match === null ? [] : [[match[1]!, command]];
    })
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
}

export async function rootStatus(
  store: Pick<AppearanceStore, "read">,
  commands: Readonly<Record<string, PluginCliCommand>>,
  json: boolean,
  ctx: PluginCliContext,
): Promise<{ status: RootStatus; text: string }> {
  const parts = featureStatusCommands(commands);
  let last: { status: RootStatus; text: string } | null = null;
  for (let attempt = 0; attempt < ATTEMPTS; attempt += 1) {
    const before = store.read();
    const features: Record<string, unknown> = {};
    const sections: string[] = [];
    for (const [feature, command] of parts) {
      const part = await runPart(command, json, ctx);
      if (!part.ok) {
        features[feature] = { error: part.error };
        sections.push(`${feature}:\n  Not available (${part.error.code}): ${part.error.message}`);
        continue;
      }
      features[feature] = json ? (JSON.parse(part.stdout) as unknown) : part.stdout;
      sections.push(`${feature}:\n${part.stdout.split("\n").map((line) => `  ${line}`).join("\n")}`);
    }
    const after = store.read();
    const coherent = before.epoch === after.epoch && before.seq === after.seq;
    const status: RootStatus = { epoch: after.epoch, seq: after.seq, revision: after.revision, coherent, features };
    last = {
      status,
      text: [`GenUI Next: appearance revision ${after.revision}, seq ${after.seq}${coherent ? "" : " (it changed while this was read)"}`, ...sections].join("\n\n"),
    };
    if (coherent) break;
  }
  return last!;
}
