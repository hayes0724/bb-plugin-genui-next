// Generative UI, server side: the active set a fence renders against, and
// the catalog writer that imports packs and saves local custom definitions.
// Server only.
//
// `genui.activeSet` answers from one read of the genui service, so its stamp,
// catalog revision, library and style all come from the same appearance
// revision. The service publishes `appearance:changed` after each change it
// commits.
//
// Every catalog write is a preview, then a commit that names what was
// previewed (import.ts, custom.ts): `genui.import.*` for files and providers,
// `genui.custom.*` for local definitions. `bb genui-next genui library
// import` (alias `add`) is the same writer from the CLI, and commands.ts holds
// the other library and component commands. The Settings manager's reads and
// writes are manager-rpc.ts, over the same command cores.
import { defineRpcContract, type BbPluginApi } from "@get-bb/plugin-sdk";
import { z } from "zod";
import type { ServerFeatureRegistration } from "../server";
import { APPEARANCE_CHANGED_CHANNEL } from "../appearance/model";
import { signalFeature } from "../appearance/signal";
import { genuiCatalog, openAppearanceStore } from "../appearance/server";
import { PACKS_METHOD, packsAnswerSchema } from "../contract/packs";
import { activeSetAnswerSchema, projectActiveSet } from "./active-answer";
import { agentRpcMethods, registerAgent } from "./agent/register";
import { importCommand } from "./cli";
import { genuiCommands } from "./commands";
import { BUILTIN_PACKS } from "./engine";
import { createImporter, exportPack, listProviders, MAX_FILE_TEXT_BYTES } from "./import";
import { galleryHandlers, galleryRpcMethods } from "./gallery-rpc";
import { managerHandlers, managerRpcMethods } from "./manager-rpc";
import { PACK_FORMAT } from "./schema";
import { createGenuiService } from "./service";

const sourceSchema = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("file"), name: z.string().min(1).max(256), text: z.string().max(MAX_FILE_TEXT_BYTES) }),
  z.strictObject({ kind: z.literal("provider"), pluginId: z.string().min(1).max(128) }),
]);
const revisionSchema = z.number().int().min(1).nullable();
const previewSchema = z.strictObject({
  added: z.array(z.string()),
  removed: z.array(z.string()),
  updated: z.array(z.string()),
  packs: z.array(z.strictObject({ id: z.string(), from: revisionSchema, to: revisionSchema })),
});
/** Outcomes are plain JSON; their shapes are CatalogOutcome, CustomOutcome and ImportOutcome. */
const outcomeSchema = z.json();

export const rpcContract = defineRpcContract({
  "genui.activeSet": { input: z.null(), output: activeSetAnswerSchema },
  "genui.import.preview": { input: z.strictObject({ sources: z.array(sourceSchema).min(1).max(32) }), output: outcomeSchema },
  "genui.import.commit": {
    input: z.strictObject({
      sources: z.array(sourceSchema).min(1).max(32),
      expected: z.record(z.string(), revisionSchema),
      preview: previewSchema,
      digests: z.array(z.string()),
    }),
    output: outcomeSchema,
  },
  "genui.import.providers": {
    input: z.null(),
    output: z.union([
      z.strictObject({ ok: z.literal(true), plugins: z.array(z.strictObject({ pluginId: z.string(), name: z.string() })) }),
      z.strictObject({ ok: z.literal(false), message: z.string() }),
    ]),
  },
  "genui.custom.preview": { input: z.strictObject({ definition: z.json(), expected: revisionSchema }), output: outcomeSchema },
  "genui.custom.save": { input: z.strictObject({ definition: z.json(), expected: revisionSchema, preview: previewSchema }), output: outcomeSchema },
  "genui.custom.previewRemove": { input: z.strictObject({ contractId: z.string(), expected: revisionSchema }), output: outcomeSchema },
  "genui.custom.remove": { input: z.strictObject({ contractId: z.string(), expected: revisionSchema, preview: previewSchema }), output: outcomeSchema },
  "genui.pack.export": { input: z.strictObject({ packId: z.string() }), output: z.strictObject({ text: z.string().nullable() }) },
  ...agentRpcMethods,
  ...managerRpcMethods,
  ...galleryRpcMethods,
});

export function registerGenuiServer(bb: BbPluginApi): ServerFeatureRegistration {
  const db = bb.storage.database();
  const store = openAppearanceStore(bb, db);
  const genui = createGenuiService(db, store, genuiCatalog, {
    publish: (signal) => signalFeature(bb, [APPEARANCE_CHANGED_CHANNEL], signal),
    log: (message, error) => bb.log.warn(`${message} ${error instanceof Error ? error.message : String(error)}`),
  });
  const importer = createImporter(genui, (pluginId) =>
    bb.sdk.plugins.callRpc({
      pluginId,
      method: PACKS_METHOD,
      input: { format: PACK_FORMAT },
      outputSchema: packsAnswerSchema,
      signal: AbortSignal.timeout(10_000),
    }),
  );
  const agent = registerAgent(bb, { db, read: () => genui.read(), issues: () => genuiCatalog.builtinIssues(db) });
  const builtins = new Set(BUILTIN_PACKS.map((pack) => pack.id));
  const json = <T>(value: T) => JSON.parse(JSON.stringify(value)) as z.core.util.JSONType;
  bb.rpc.register(rpcContract, {
    "genui.activeSet": () => projectActiveSet(genui.read(), genuiCatalog.builtinIssues(db)),
    "genui.import.preview": async ({ sources }) => json(await importer.preview(sources)),
    "genui.import.commit": async (input) => json(await importer.commit(input)),
    "genui.import.providers": () => listProviders((method) => bb.sdk.plugins.experimental_discoverRpc({ method }), bb.pluginId),
    "genui.custom.preview": ({ definition, expected }) => json(genui.previewDefinition(definition, expected)),
    "genui.custom.save": ({ definition, expected, preview }) => json(genui.saveDefinition(definition, expected, preview)),
    "genui.custom.previewRemove": ({ contractId, expected }) => json(genui.previewRemoveDefinition(contractId, expected)),
    "genui.custom.remove": ({ contractId, expected, preview }) => json(genui.removeDefinition(contractId, expected, preview)),
    "genui.pack.export": ({ packId }) => ({ text: exportPack(genui.read().catalog, packId) }),
    ...agent.handlers,
    ...managerHandlers(genui, builtins),
    ...galleryHandlers(genui, builtins),
  });
  return {
    commands: {
      // `library add` is the spec's name for the same command, hidden from help.
      "genui library import": { ...importCommand(importer), aliases: ["genui library add"] },
      ...genuiCommands(genui),
      ...agent.commands,
    },
  };
}
