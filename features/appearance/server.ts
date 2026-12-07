// The appearance store on the plugin's database. Server only.
import { cliCommand, defineRpcContract, experimental_PluginRpcRefusal, type BbPluginApi } from "@get-bb/plugin-sdk";
import { z } from "zod";
import type { ServerFeatureRegistration, SharedServices } from "../server";
import type Database from "better-sqlite3";
import { backgroundCopy } from "../background/legacy-copy";
import { BUILTIN_PACKS, GENUI_ENGINE } from "../genui/engine";
import { createCatalogTable } from "../genui/persist";
import { appearanceSnapshotSchema } from "./model";
import { appearanceFamilies, appearancePaths } from "./paths";
import { createResetter, resetCommand, resetInputSchema, resetReplySchema } from "./reset";
import { rootStatus } from "./root-status";
import { createAppearanceStore, type AppearanceStore } from "./store";

/** The installed component catalog every appearance revision names. Its snapshots are cached per revision. */
export const genuiCatalog = createCatalogTable({ env: GENUI_ENGINE, builtins: BUILTIN_PACKS });

/**
 * The store over `bb`'s database. It holds no state of its own (every read and
 * write goes to the head row), so each feature may open its own. Pass the
 * handle a feature already holds so its own reads share the store's
 * transactions.
 */
export function openAppearanceStore(bb: BbPluginApi, db: Database.Database = bb.storage.database()): AppearanceStore {
  return createAppearanceStore(db, {
    paths: appearancePaths,
    families: appearanceFamilies,
    copy: backgroundCopy,
    catalog: genuiCatalog,
  });
}

/**
 * Seeds the head on the first start, writes a fresh epoch and imports what an
 * older build changed in background_state. `server.ts` calls it on every
 * start, after the migrations and before any feature registers.
 */
export function ensureAppearanceHead(bb: BbPluginApi): void {
  openAppearanceStore(bb).start();
}

export const rpcContract = defineRpcContract({
  "appearance.get": { input: z.null(), output: appearanceSnapshotSchema },
  /** The full appearance reset's effect at the head, written nowhere: its basis and digest are what appearance.reset checks. */
  "appearance.resetPreview": { input: z.null(), output: resetReplySchema },
  /** The full appearance reset, checked against the preview's basis (and digest). A conflict is refused with its reason. */
  "appearance.reset": { input: resetInputSchema, output: resetReplySchema },
});

/**
 * The read-only view of every feature's appearance: the layers, the resolved
 * values with their sources and issues, and where it sits in commit order.
 * Writes go through each feature's own entry points.
 */
export function registerAppearanceServer(bb: BbPluginApi, shared: SharedServices = {}): ServerFeatureRegistration {
  const store = openAppearanceStore(bb);
  const resetter = createResetter(bb, store);
  bb.rpc.register(rpcContract, {
    "appearance.resetPreview": () => resetter.preview(),
    "appearance.reset": ({ expected, digest }) => {
      const { outcome, reply } = resetter.apply({ expected, ...(digest === undefined ? {} : { digest }) });
      if (outcome.ok) return reply!;
      if (outcome.code === "invalid") throw new experimental_PluginRpcRefusal({ code: "invalid", message: outcome.issues[0]?.message ?? "Not accepted.", issues: [] });
      throw new experimental_PluginRpcRefusal({
        code: "conflict",
        message: `The appearance changed since the preview (${outcome.reason}); preview the reset again.`,
        issues: [{ message: outcome.reason, path: ["reason"] }, ...outcome.conflicts.map((conflict) => ({ message: "changed", path: [conflict.path] }))],
      });
    },
    "appearance.get": () => {
      const view = store.read();
      return {
        epoch: view.epoch,
        seq: view.seq,
        revision: view.revision,
        activationRev: view.activationRev,
        catalogRev: view.catalogRev!,
        activation: view.activation,
        layers: view.layers,
        values: view.values,
        sources: view.sources,
        issues: view.issues,
      };
    },
  });
  return {
    commands: {
      reset: cliCommand({
        summary: "Restore the fresh-install appearance: preview what it clears; --expect TOKEN applies that preview, --yes applies it unchecked",
        options: {
          json: { type: "boolean" as const, description: "Emit machine-readable JSON" },
          yes: { type: "boolean" as const, description: "Apply whatever the reset clears now, without a preview" },
          expect: {
            type: "string" as const,
            description: "Apply only what this token from `bb genui-next reset` showed; refused if the appearance changed since",
            placeholder: "TOKEN",
          },
        },
        run: (input) =>
          resetCommand(resetter, { json: input.options.json === true, yes: input.options.yes === true, expect: input.options.expect as string | undefined }),
      }),
      status: cliCommand({
        summary: "One status across GenUI Next: each feature's own status, read at one appearance revision; exits 0 even when a part cannot answer, which it shows as not available (with --json, as { error })",
        options: { json: { type: "boolean" as const, description: "Emit machine-readable JSON" } },
        run: async (input, ctx) => {
          const { status, text } = await rootStatus(store, shared.commands ?? {}, input.options.json === true, ctx);
          return { exitCode: 0, stdout: input.options.json ? JSON.stringify(status) : text };
        },
      }),
    },
  };
}
