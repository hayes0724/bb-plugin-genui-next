// Theme sync, server side: the background service that keeps the appearance
// layers reconciled with BB's palette selection, the `theme.*` RPCs and the
// `bb genui-next theme` CLI. Server only.
import {
  PluginCliError,
  cliCommand,
  defineRpcContract,
  experimental_PluginRpcRefusal,
  type BbPluginApi,
  type PluginCliCommand,
} from "@get-bb/plugin-sdk";
import { z } from "zod";
import type { ServerFeatureRegistration, SharedServices } from "../server";
import { openAppearanceStore } from "../appearance/server";
import type { ReviewedTheme } from "../appearance/store";
import { onFeatureSignal, signalAll } from "../appearance/signal";
import { createStager } from "../background/stage";
import { presetAnswerSchema } from "../contract/envelope";
import { createFontStager } from "../fonts/stage";
import { createAssetStep } from "./assets";
import {
  themeInheritInputSchema,
  themeInheritReplySchema,
  themePreviewInputSchema,
  themePreviewSchema,
  themeReapplyInputSchema,
  themeRetryInputSchema,
  STATUS_FILTERS,
  themeRunReplySchema,
  themeStatusInputSchema,
  themeStatusSchema,
  type StatusFilter,
  type ThemeInheritReply,
  type ThemeRunReply,
  type ThemeStatus,
} from "./model";
import { supplierState } from "./observe";
import { createThemeSync, type SyncDeps, type SyncEvent, type SyncHost } from "./service";
import { describePreview, previewTheme, ThemeReadError, UnknownThemeError, type ResolveTheme } from "./preview";
import { describeSchema, themeSchema } from "./schema-text";
import { filterStatus, themeStatus } from "./status";

export const rpcContract = defineRpcContract({
  "theme.status": { input: themeStatusInputSchema, output: themeStatusSchema },
  "theme.inherit": { input: themeInheritInputSchema, output: themeInheritReplySchema },
  "theme.retry": { input: themeRetryInputSchema, output: themeRunReplySchema },
  "theme.reapply": { input: themeReapplyInputSchema, output: themeRunReplySchema },
  "theme.preview": { input: themePreviewInputSchema, output: themePreviewSchema },
});

export const THEME_SYNC_SERVICE = "theme-sync";

/** The service's view of BB, over bb.sdk. It has no way to write the palette selection (invariant 1). */
export function syncHostOf(bb: BbPluginApi): SyncHost {
  return {
    themeGet: (signal) => bb.sdk.theme.get({ signal }),
    themeCatalog: (signal) => bb.sdk.theme.catalog({ signal }),
    pluginsList: (signal) => bb.sdk.plugins.list({ signal }),
    callPreset: ({ pluginId, localId, signal }) =>
      bb.sdk.plugins.callRpc({ pluginId, method: "preset.get", input: { themeId: localId }, outputSchema: presetAnswerSchema, signal }),
    subscribe: (event: SyncEvent, callback) => bb.sdk.subscribe({ event, callback } as Parameters<typeof bb.sdk.subscribe>[0]),
  };
}

const jsonOption = { json: { type: "boolean" as const, description: "Emit machine-readable JSON" } };

export function registerThemeServer(
  bb: BbPluginApi,
  shared: SharedServices,
  options: Partial<Pick<SyncDeps, "now" | "timers" | "pollMs" | "holdMs" | "fault" | "fetchTimeoutMs" | "readTimeoutMs">> = {},
): ServerFeatureRegistration & { sync: ReturnType<typeof createThemeSync> } {
  if (shared.mediaHasher === undefined) throw new Error("Theme sync registers after the background feature, which provides the media hasher.");
  const db = bb.storage.database();
  const store = openAppearanceStore(bb, db);
  const host = syncHostOf(bb);
  const stager = createStager({ db, store, hasher: shared.mediaHasher });
  const fontStager = createFontStager({ db, store });
  const sync = createThemeSync({
    host,
    store,
    assets: createAssetStep({
      stageClip: (request) => stager.stageClip(request),
      stageFont: (request) => fontStager.stageFont(request),
      ...(options.now === undefined ? {} : { now: options.now }),
    }),
    signal: (view) => signalAll(bb, view),
    log: (message) => bb.log.warn(message),
    ...options,
  });
  // A feature's own commit, signalled on its own channels: no catch-up on the others.
  onFeatureSignal(bb, (view) => sync.featureSignalled(view));
  bb.background.service(THEME_SYNC_SERVICE, { start: (signal) => sync.start(signal) });

  async function status(): Promise<ThemeStatus> {
    const view = store.read();
    const pluginId = view.activation?.supplier?.pluginId ?? store.lastFold()?.from.split(":")[0] ?? null;
    let supplier = null;
    if (pluginId !== null) {
      try {
        supplier = supplierState(await host.pluginsList(AbortSignal.timeout(10_000)), pluginId);
      } catch {
        supplier = null;
      }
    }
    return themeStatus(view, sync.state(), { fold: store.lastFold(), supplier });
  }

  /** `theme retry PATH` named nothing the current theme has to retry. */
  /** A retry path naming none of the theme's failed assets. One code for the CLI and the RPC (as its issue). */
  class RetryPathError extends Error {
    readonly code = "invalid_path";
    readonly hint = "Run `bb genui-next theme status --filter problems` for the assets that failed.";
  }
  const resolveTheme: ResolveTheme = (themeId, signal) => bb.sdk.theme.resolve({ themeId, signal });
  const preview = (themeId: string) => previewTheme({ host, resolveTheme, store }, themeId);

  async function runRequest(kind: "retry" | "reapply", reviewed?: ReviewedTheme, path?: string): Promise<ThemeRunReply> {
    // Checked before the request, with nothing awaited in between: a change
    // after this is handled by the run (another palette supersedes it; an
    // edit after the reviewed revision is kept).
    if (reviewed !== undefined) {
      const check = store.checkReview(reviewed);
      if (!check.ok && check.code === "invalid") throw new experimental_PluginRpcRefusal({ code: "invalid", message: check.message, issues: [] });
      if (!check.ok) {
        return {
          outcome: "conflict",
          message: "The theme or your settings changed since this was reviewed.",
          conflict: { reason: check.reason, conflicts: check.conflicts },
          status: await status(),
        };
      }
    }
    const result = await sync.request(kind, undefined, {
      ...(reviewed === undefined ? {} : { keepEditsAfter: reviewed.revision }),
      ...(path === undefined ? {} : { path }),
    });
    if (result.kind === "refused") throw new RetryPathError(result.message);
    const reply = (outcome: ThemeRunReply["outcome"], detail: { reason?: string; message?: string } = {}) => async (): Promise<ThemeRunReply> => ({
      outcome,
      ...detail,
      status: await status(),
    });
    const map: Record<string, () => Promise<ThemeRunReply>> = {
      nothing: reply("unchanged", { message: path === undefined ? "Nothing to retry." : `Nothing to retry for ${path}: its assets are in use.` }),
      idle: reply("unchanged"),
      skipped: reply("not_running", { message: "Theme sync is not running." }),
      stale: reply("superseded"),
      superseded: reply("superseded", { message: "The palette selection changed; the new one is applied instead." }),
      holding: reply("holding"),
      waiting_supplier: reply("waiting_supplier", { message: "The theme's plugin is not running." }),
      timeout: reply("timeout", { message: "The run did not finish within 30 s; it continues in the background." }),
    };
    if (result.kind !== "ran") return map[result.kind]!();
    const outcome = result.outcome;
    if (outcome.kind === "failed") return reply("failed", { reason: outcome.reason, message: outcome.message })();
    return reply(outcome.kind)();
  }

  type InheritAnswer = { refused: Array<{ path: string; message: string }> } | ThemeInheritReply;
  async function inherit(paths: readonly string[], expected?: { epoch: string; revision: number }): Promise<InheritAnswer> {
    // Through the service's commit guard: a signal that throws after the commit is logged, not answered as an error.
    const outcome = await sync.edit((tx) => tx.write({ expected: expected ?? null, inherit: paths, cause: "edit" }));
    if (!outcome.ok && outcome.code === "invalid") return { refused: outcome.issues };
    return {
      changed: outcome.ok && outcome.changed,
      ...(!outcome.ok && outcome.code === "conflict" ? { conflict: { reason: outcome.reason, conflicts: outcome.conflicts } } : {}),
      status: await status(),
    };
  }

  bb.rpc.register(rpcContract, {
    "theme.status": async (input) => {
      const s = await status();
      return input === null ? s : filterStatus(s, input.filter);
    },
    "theme.inherit": async ({ paths, expected }) => {
      const answer = await inherit(paths, expected);
      if ("refused" in answer) {
        const issue = answer.refused[0];
        throw new experimental_PluginRpcRefusal({ code: "invalid", message: issue === undefined ? "Not accepted." : `${issue.path}: ${issue.message}`, issues: [] });
      }
      return answer;
    },
    "theme.retry": async (input) => {
      try {
        return await runRequest("retry", undefined, input?.path);
      } catch (error) {
        if (error instanceof RetryPathError) {
          throw new experimental_PluginRpcRefusal({ code: "invalid", message: `${error.message} ${error.hint}`, issues: [{ message: error.code, path: ["path"] }] });
        }
        throw error;
      }
    },
    "theme.reapply": (input) => runRequest("reapply", input?.expected),
    "theme.preview": async ({ themeId }) => {
      try {
        return await preview(themeId);
      } catch (error) {
        // The refusal codes are BB's fixed set, so the stable code rides in the issue, as the CLI's error.code.
        if (error instanceof UnknownThemeError) {
          throw new experimental_PluginRpcRefusal({ code: "not_found", message: `${error.message} ${error.hint}`, issues: [{ message: error.code, path: ["themeId"] }] });
        }
        throw error;
      }
    },
  });

  // ---- CLI ------------------------------------------------------------------

  const describe = (s: ThemeStatus) =>
    [
      `Theme: ${s.themeId ?? "none"} (${s.identity ?? "no claim"})`,
      `Phase: ${s.phase}${s.reason === undefined ? "" : ` (${s.reason})`}`,
      ...(s.message === undefined ? [] : [s.message]),
      ...(s.supplier === null ? [] : [`Supplier: ${s.supplier.pluginId} ${s.supplier.version} (${s.supplier.status ?? "unknown"})`]),
      ...Object.entries(s.assets).map(([key, asset]) => `Asset ${key}: ${asset.outcome}`),
      ...(s.retry === null ? [] : [`Retry: attempt ${s.retry.attempt} at ${new Date(s.retry.at).toISOString()}`]),
      s.memory.lastRun === null
        ? "Last run: none since the service started"
        : `Last run: ${s.memory.lastRun.cause}${s.memory.lastRun.followUp ? " (follow-up)" : ""} for ${s.memory.lastRun.identity} at ${new Date(s.memory.lastRun.at).toISOString()}`,
      `Revision ${s.revision}, seq ${s.seq}`,
    ].join("\n");

  /** The leaves a filtered status kept, one per line: `path = value (source)` and any issue. */
  const describeLeaves = (s: ThemeStatus, filter: StatusFilter) => {
    const lines = Object.entries(s.leaves).map(
      ([path, leaf]) =>
        `${path} = ${JSON.stringify(leaf.value ?? null)} (${leaf.source ?? "unset"})${leaf.issue === undefined ? "" : `: ${leaf.issue}`}${leaf.keptFrom === undefined ? "" : `, kept from ${leaf.keptFrom}`}`,
    );
    return lines.length > 0 ? lines : [filter === "overrides" ? "No overrides: every setting comes from the theme or its default." : "No problems in the settings."];
  };

  const runCommand = (kind: "retry" | "reapply", summary: string): PluginCliCommand =>
    cliCommand({
      summary,
      ...(kind === "retry"
        ? {
            positionals: [
              { name: "path", description: "Retry only this asset (as `theme status` lists it) or the setting it feeds, for example background.media or fonts.mono" },
            ],
          }
        : {}),
      options: { ...jsonOption },
      run: async (input) => {
        const path = (input.positionals as { path?: string }).path;
        let answer: ThemeRunReply;
        try {
          answer = await runRequest(kind, undefined, path === undefined || path === "" ? undefined : path);
        } catch (error) {
          if (error instanceof RetryPathError) throw new PluginCliError(error.message, { code: error.code, hint: error.hint });
          throw error;
        }
        return {
          exitCode: answer.outcome === "failed" ? 1 : 0,
          stdout: input.options.json ? JSON.stringify(answer) : `${answer.outcome}${answer.message === undefined ? "" : `: ${answer.message}`}\n${describe(answer.status)}`,
        };
      },
    });

  const commands: Record<string, PluginCliCommand> = {
    "theme status": cliCommand({
      summary: "Show the theme the appearance is reconciled for, its phase and each setting's source",
      options: {
        ...jsonOption,
        filter: {
          type: "enum" as const,
          values: [...STATUS_FILTERS],
          description: "Only your overrides (edits and personal choices), or only problems (issues, fallbacks and assets not in use)",
        },
      },
      run: async (input) => {
        const filter = input.options.filter as StatusFilter | undefined;
        const full = await status();
        const s = filter === undefined ? full : filterStatus(full, filter);
        if (input.options.json) return { exitCode: 0, stdout: JSON.stringify(s) };
        return { exitCode: 0, stdout: filter === undefined ? describe(s) : [describe(s), ...describeLeaves(s, filter)].join("\n") };
      },
    }),
    "theme inherit": cliCommand({
      summary: "Give settings back to the layer below: a theme edit, a personal choice, or a plain palette's value",
      positionals: [{ name: "paths", description: "Setting paths, comma-separated (for example background.glass)", required: true }],
      options: {
        ...jsonOption,
        expected: { type: "string" as const, description: "The revision this is based on; refused if those settings changed since" },
      },
      run: async (input) => {
        const paths = input.positionals.paths.split(",").map((path) => path.trim()).filter((path) => path !== "");
        const raw = input.options.expected;
        let expected: { epoch: string; revision: number } | undefined;
        if (raw !== undefined && raw !== "") {
          const revision = Number(raw);
          if (!Number.isInteger(revision)) throw new PluginCliError(`--expected must be a revision number, not "${raw}".`, { code: "invalid" });
          expected = { epoch: store.read().epoch, revision };
        }
        const answer = await inherit(paths, expected);
        if ("refused" in answer) {
          const issue = answer.refused[0];
          throw new PluginCliError(issue === undefined ? "Not accepted." : `${issue.path}: ${issue.message}`, { code: "invalid" });
        }
        const text = answer.conflict !== undefined ? `Conflict (${answer.conflict.reason}): ${answer.conflict.conflicts.map((c) => c.path).join(", ")}` : answer.changed ? "Inherited." : "Nothing to inherit.";
        return { exitCode: answer.conflict === undefined ? 0 : 1, stdout: input.options.json ? JSON.stringify(answer) : text };
      },
    }),
    "theme schema": cliCommand({
      summary: "List every setting a theme's preset may carry, with its allowed values and default; --json adds the JSON Schema",
      options: { ...jsonOption },
      run: (input) => {
        const schema = themeSchema();
        return { exitCode: 0, stdout: input.options.json ? JSON.stringify(schema) : describeSchema(schema) };
      },
    }),
    "theme preview": cliCommand({
      summary: "Show what choosing a BB palette would change, without choosing it: each setting now and after",
      positionals: [{ name: "id", description: "The BB theme id, as `bb theme list` shows it (for example plugin:acme:dawn)", required: true }],
      options: { ...jsonOption },
      run: async (input) => {
        let answer;
        try {
          answer = await preview(input.positionals.id);
        } catch (error) {
          // Only a palette BB does not have and BB's own reads are refusals; anything else is a fault and stays one.
          if (error instanceof UnknownThemeError || error instanceof ThemeReadError) throw new PluginCliError(error.message, { code: error.code, hint: error.hint });
          throw error;
        }
        return { exitCode: 0, stdout: input.options.json ? JSON.stringify(answer) : describePreview(answer) };
      },
    }),
    "theme retry": runCommand("retry", "Retry what failed for the current theme: its failed assets, or the whole theme; with a path, only that asset or setting"),
    "theme reapply": runCommand("reapply", "Reset to theme: fetch it again and clear your edits to it on success; personal choices stay"),
  };

  return { commands, sync };
}
