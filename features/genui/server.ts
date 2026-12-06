// Generative UI, server side: the active set a fence renders against.
// Server only.
//
// `genui.activeSet` answers from one read of the genui service, so its stamp,
// catalog revision, library and style all come from the same appearance
// revision. The service publishes `appearance:changed` after each change it
// commits; writes to the selection and the catalog land with the manager.
import { defineRpcContract, type BbPluginApi } from "@get-bb/plugin-sdk";
import { z } from "zod";
import type { ServerFeatureRegistration } from "../server";
import { APPEARANCE_CHANGED_CHANNEL } from "../appearance/model";
import { genuiCatalog, openAppearanceStore } from "../appearance/server";
import { activeSetAnswerSchema, projectActiveSet } from "./active-answer";
import { createGenuiService } from "./service";

export const rpcContract = defineRpcContract({
  "genui.activeSet": { input: z.null(), output: activeSetAnswerSchema },
});

export function registerGenuiServer(bb: BbPluginApi): ServerFeatureRegistration {
  const db = bb.storage.database();
  const store = openAppearanceStore(bb, db);
  const genui = createGenuiService(db, store, genuiCatalog, {
    publish: (signal) => bb.realtime.publish(APPEARANCE_CHANGED_CHANNEL, signal),
    log: (message, error) => bb.log.warn(`${message} ${error instanceof Error ? error.message : String(error)}`),
  });
  bb.rpc.register(rpcContract, {
    "genui.activeSet": () => projectActiveSet(genui.read(), genuiCatalog.builtinIssues(db)),
  });
  return { commands: {} };
}
