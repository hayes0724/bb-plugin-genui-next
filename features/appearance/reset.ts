// `bb genui-next reset` and `appearance.reset`: the full appearance reset
// (spec, Preset v2 Reset row). It clears the base and the edits of every path
// whose spec says `clear` (and any entry no spec knows), and keeps the
// activation and its preset, every inventory and generative UI's selection
// (`keep`, participation). The stored preset then resolves at once: no fetch,
// no Reset to theme.
//
// It is destructive, so the CLI previews by default: `reset` prints what
// would change and a token; `reset --expect TOKEN` applies exactly that
// preview, checked against its basis (the appearance epoch and revision) and
// its digest (the cleared paths and the values after) inside the write's
// transaction; `reset --yes` applies whatever the reset clears at the head,
// unchecked, as the feature resets do. Refusals use the codes the genui write
// commands use: conflict_epoch, conflict_path, conflict_effect. Server only.
import { PluginCliError, type BbPluginApi } from "@get-bb/plugin-sdk";
import { z } from "zod";
import { decodeToken, effectDigest, encodeToken, USAGE_EXIT } from "../shared/preview-token";
import { basisSchema } from "./model";
import { signalAll } from "./signal";
import type { AppearanceStore, AppearanceView, Basis, ResetOutcome, ResetPlan, Source } from "./store";

const sideSchema = z.strictObject({ value: z.unknown().optional(), source: z.enum(["edit", "preset", "base", "default", "fallback"]).optional() });

export const resetReplySchema = z.strictObject({
  /** False for a preview: nothing was written. */
  applied: z.boolean(),
  changed: z.boolean(),
  epoch: z.string(),
  revision: z.strictObject({ before: z.number().int(), after: z.number().int() }),
  /** Paths whose base or edits entry is (or would be) removed. */
  clear: z.array(z.string()),
  /** Held paths the reset keeps: generative UI's libraries, components and bindings. */
  kept: z.array(z.string()),
  /** Stored entries no setting knows; cleared with the rest. */
  unknown: z.array(z.string()),
  /** Each setting whose value or source changes, before and after. */
  changes: z.array(z.strictObject({ path: z.string(), from: sideSchema, to: sideSchema })),
  /** What the settings resolve to afterwards: the theme's preset, or factory defaults and why. */
  note: z.string(),
  /** A preview's digest of exactly this reset, for `appearance.reset`'s check. */
  digest: z.string(),
});
export type ResetReply = z.infer<typeof resetReplySchema>;

export const resetInputSchema = z.strictObject({
  /** The head the preview showed. */
  expected: basisSchema,
  /** The preview's digest; omitted, only the basis is checked. */
  digest: z.string().regex(/^[0-9a-f]{64}$/).optional(),
});

/** The digest of one reset: the paths it clears and how the head resolves after it. */
export const resetDigest = (plan: ResetPlan): string =>
  effectDigest({ clear: plan.clear }, { values: plan.after.values, sources: plan.after.sources });

const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

function changesOf(view: AppearanceView, plan: ResetPlan): ResetReply["changes"] {
  const paths = [...new Set([...Object.keys(view.sources), ...Object.keys(plan.after.sources), ...plan.clear])].sort();
  return paths
    .filter((path) => !same(view.values[path], plan.after.values[path]) || view.sources[path] !== plan.after.sources[path])
    .map((path) => ({
      path,
      from: { value: view.values[path], source: view.sources[path] as Source | undefined },
      to: { value: plan.after.values[path], source: plan.after.sources[path] },
    }));
}

/** What the settings resolve to after a reset at this head. */
function noteOf(view: AppearanceView): string {
  const activation = view.activation;
  if (activation === null) return "No theme preset is applied, so every cleared setting goes back to its factory default.";
  if (activation.failure !== undefined) {
    return `The theme could not be read (${activation.failure.reason}), so every cleared setting goes back to its factory default. \`bb genui-next theme retry\` reads the theme again.`;
  }
  return `The theme's preset (${activation.themeId ?? activation.identity}) applies at once where it sets a value; the rest go back to their factory defaults.`;
}

function replyOf(view: AppearanceView, plan: ResetPlan, applied: { changed: boolean; after: number } | null): ResetReply {
  return {
    applied: applied !== null,
    changed: applied?.changed ?? false,
    epoch: view.epoch,
    revision: { before: view.revision, after: applied?.after ?? view.revision },
    clear: plan.clear,
    kept: plan.kept,
    unknown: plan.unknown,
    changes: changesOf(view, plan),
    note: noteOf(view),
    digest: resetDigest(plan),
  };
}

export interface Resetter {
  /** The reset's effect at the head, and the basis to apply it against. */
  preview(): ResetReply;
  /** Applies the reset: checked against `expected` (and `digest`, when given), or blind. The outcome is the store's. */
  apply(check: { expected: Basis; digest?: string } | null): { outcome: ResetOutcome; reply: ResetReply | null };
}

export function createResetter(bb: Pick<BbPluginApi, "realtime">, store: AppearanceStore): Resetter {
  return {
    preview() {
      const { plan, view } = store.planReset();
      return replyOf(view, plan, null);
    },
    apply(check) {
      // The head before and the plan are read inside the write's transaction, so the reply is the reset that committed.
      let before: AppearanceView | null = null;
      let applied: ResetPlan | null = null;
      const result = store.transact((tx) => {
        before = tx.read();
        return tx.resetAll({
          expected: check?.expected ?? null,
          accept: (plan) => {
            applied = plan;
            return check?.digest === undefined || resetDigest(plan) === check.digest;
          },
        });
      });
      const outcome = result.value;
      if (!outcome.ok) return { outcome, reply: null };
      // After the commit, as every writer signals: a client re-reads on any channel.
      if (result.changed) signalAll(bb, result.view);
      return { outcome, reply: replyOf(before!, applied!, { changed: outcome.changed, after: result.view.revision }) };
    },
  };
}

// ---------------------------------------------------------------- the CLI

const refuse = (code: string, message: string, hint?: string): never => {
  throw new PluginCliError(message, { code, exitCode: 1, ...(hint === undefined ? {} : { hint }) });
};

/** A refused checked reset, as the CLI reports it: the genui write commands' codes. */
function refusal(outcome: Exclude<ResetOutcome, { ok: true }>, resetter: Resetter): never {
  const again = "Run `bb genui-next reset` to review a new preview and get a new token.";
  if (outcome.code === "invalid") return refuse("invalid", `Refused: ${outcome.issues.map((issue) => `${issue.path}: ${issue.message}`).join("; ")}`, again);
  if (outcome.reason === "epoch") return refuse("conflict_epoch", "BB restarted since the preview, so it no longer applies.", again);
  if (outcome.reason === "leaf") {
    return refuse("conflict_path", `Changed since the preview (now at revision ${outcome.revision}): ${outcome.conflicts.map((c) => c.path).join(", ")}.`, again);
  }
  // The theme moved, or the reset's effect did: show the effect now, with its own token.
  const now = resetter.preview();
  return refuse(
    "conflict_effect",
    `The reset's effect moved since the preview (now at revision ${now.revision.before}):\n${describeChanges(now).join("\n")}`,
    `To apply this effect instead: --expect ${tokenOf(now)}`,
  );
}

const tokenOf = (reply: ResetReply) => encodeToken({ v: 1, kind: "reset", basis: { epoch: reply.epoch, revision: reply.revision.before }, digest: reply.digest });

const shown = (side: { value?: unknown; source?: Source | undefined }) => `${JSON.stringify(side.value ?? null)} (${side.source ?? "unset"})`;

function describeChanges(reply: ResetReply): string[] {
  const lines: string[] = [];
  let owner: string | null = null;
  for (const change of reply.changes) {
    const group = change.path.split(".")[0]!;
    if (group !== owner) {
      owner = group;
      lines.push(`${group}:`);
    }
    lines.push(`  ${change.path}: ${shown(change.from)} -> ${shown(change.to)}`);
  }
  if (reply.changes.length === 0) lines.push("No setting would change.");
  return lines;
}

function describeKept(reply: ResetReply): string[] {
  return [
    ...(reply.kept.length > 0 ? [`Kept (your generative UI libraries, components and bindings): ${reply.kept.join(", ")}`] : []),
    ...(reply.unknown.length > 0 ? [`Cleared too (stored values no setting knows): ${reply.unknown.join(", ")}`] : []),
    "Libraries of backgrounds, fonts and components, and which projects use generative UI, are kept.",
  ];
}

export interface ResetFlags {
  json: boolean;
  yes: boolean;
  expect: string | undefined;
}

/** `bb genui-next reset`: the preview by default; `--expect TOKEN` applies it checked; `--yes` applies blind. */
export function resetCommand(resetter: Resetter, flags: ResetFlags): { exitCode: number; stdout: string } {
  if (flags.yes && flags.expect !== undefined) {
    throw new PluginCliError("--yes and --expect cannot go together: --expect applies one preview, --yes whatever the reset clears now.", {
      code: "usage",
      exitCode: USAGE_EXIT,
      hint: "Use --expect TOKEN from `bb genui-next reset`, or --yes alone.",
    });
  }
  if (!flags.yes && flags.expect === undefined) {
    const preview = resetter.preview();
    const token = tokenOf(preview);
    if (flags.json) return { exitCode: 0, stdout: JSON.stringify({ ...preview, token }) };
    return {
      exitCode: 0,
      stdout: [
        `Full appearance reset, preview at revision ${preview.revision.before}. Nothing was changed.`,
        ...describeChanges(preview),
        ...describeKept(preview),
        preview.note,
        `To apply exactly this: --expect ${token}`,
        "To apply whatever the reset clears at that moment: --yes",
      ].join("\n"),
    };
  }
  const token = flags.expect === undefined ? null : decodeToken(flags.expect, "reset", "Run `bb genui-next reset` to get one.");
  const { outcome, reply } = resetter.apply(token === null ? null : { expected: token.basis, digest: token.digest });
  if (!outcome.ok) return refusal(outcome, resetter);
  const done = reply!;
  if (flags.json) return { exitCode: 0, stdout: JSON.stringify(done) };
  return {
    exitCode: 0,
    stdout: [
      ...(done.changed ? [`Reset: ${done.clear.length} stored setting(s) cleared.`, ...describeChanges(done)] : ["Nothing to reset: no setting of yours is stored."]),
      ...describeKept(done),
      done.note,
      done.changed ? `Revision ${done.revision.before} -> ${done.revision.after}.` : `Revision ${done.revision.before}.`,
    ].join("\n"),
  };
}
