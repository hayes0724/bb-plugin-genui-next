// What this build of the generative-UI engine can serve, and the packs it
// ships. Shared by the server and the app bundle.
//
// The native renderer keys are the renderers compiled into the bundle; the
// list stays empty until the renderers land (the OpenUI adapter). Every
// catalog revision records the engine it was resolved under, so changing this
// file makes the next start commit a new catalog revision (persist.ts).
import type { CatalogEnvironment } from "./catalog";
import type { PackInput } from "./schema";

export const GENUI_ENGINE: CatalogEnvironment = Object.freeze({
  engineVersion: "1.0.0",
  nativeRenderers: Object.freeze(new Set<string>()) as ReadonlySet<string>,
});

/** Packs installed on a fresh catalog. None yet. */
export const BUILTIN_PACKS: readonly PackInput[] = Object.freeze([]);
