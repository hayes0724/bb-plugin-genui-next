// The appearance store on the plugin's database. Server only.
import { cliCommand, defineRpcContract, type BbPluginApi } from "@get-bb/plugin-sdk";
import { z } from "zod";
import type { ServerFeatureRegistration, SharedServices } from "../server";
import type Database from "better-sqlite3";
import { backgroundCopy } from "../background/legacy-copy";
import { BUILTIN_PACKS, GENUI_ENGINE } from "../genui/engine";
import { createCatalogTable } from "../genui/persist";
import { appearanceSnapshotSchema } from "./model";
import { appearanceFamilies, appearancePaths } from "./paths";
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
});

/**
 * The read-only view of every feature's appearance: the layers, the resolved
 * values with their sources and issues, and where it sits in commit order.
 * Writes go through each feature's own entry points.
 */
export function registerAppearanceServer(bb: BbPluginApi, shared: SharedServices = {}): ServerFeatureRegistration {
  const store = openAppearanceStore(bb);
  bb.rpc.register(rpcContract, {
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
      status: cliCommand({
        summary: "One status across GenUI Next: each feature's own status, read at one appearance revision",
        options: { json: { type: "boolean" as const, description: "Emit machine-readable JSON" } },
        run: async (input, ctx) => {
          const { status, text } = await rootStatus(store, shared.commands ?? {}, input.options.json === true, ctx);
          return { exitCode: 0, stdout: input.options.json ? JSON.stringify(status) : text };
        },
      }),
    },
  };
}
