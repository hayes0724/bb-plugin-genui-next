// The server-side feature registry. The bundler needs static imports, so each
// feature is listed explicitly; adding a feature is one import and one entry
// here (and in features/app.ts if it has UI). Root `server.ts` loops over the
// array in order.
//
// The registries are split by side because the browser bundle must never reach
// a module that imports Node builtins: one file holding both arrays would pull
// every feature's server code into dist/app.js and fail the build.
import type { BbPluginApi, PluginCliCommand } from "@get-bb/plugin-sdk";
import { registerAppearanceServer } from "./appearance/server";
import { registerBackgroundServer as registerBackground } from "./background/server";
import { registerChatServer } from "./chat/server";
import { registerFontsServer } from "./fonts/server";
import type { MediaHasher } from "./background/hasher";
import { registerThemeServer as registerTheme } from "./theme-sync/server";
import { registerGenuiServer } from "./genui/server";

/** What a feature's server registration hands back to `server.ts`. */
export interface ServerFeatureRegistration {
  /**
   * CLI commands keyed by invocation path under `bb genui-next`, for example
   * `"background status"`. A plugin has one CLI registration, so `server.ts`
   * merges every feature's map and refuses a duplicate key.
   */
  commands: Record<string, PluginCliCommand>;
}

/** What an earlier feature provides to a later one, filled in registration order. */
export interface SharedServices {
  /** The background feature's content hasher; theme sync's staging waits on it. */
  mediaHasher?: MediaHasher;
  /**
   * Every feature's CLI commands, merged by `server.ts` as each registers:
   * complete once all have registered, so read it only when a command runs
   * (the root `status` runs each feature's own status command).
   */
  commands?: Readonly<Record<string, PluginCliCommand>>;
}

export type ServerFeature = (
  bb: BbPluginApi,
  shared: SharedServices,
) => ServerFeatureRegistration | Promise<ServerFeatureRegistration>;

export const serverFeatures: readonly ServerFeature[] = [
  registerAppearanceServer,
  function registerBackgroundServer(bb, shared) {
    const registration = registerBackground(bb);
    shared.mediaHasher = registration.hasher;
    return registration;
  },
  registerChatServer,
  // Fonts: the /fonts/file route. Theme sync stages and promotes fonts through fonts/stage.ts and fonts/promote.ts.
  registerFontsServer,
  // Theme sync, under `theme`; after background, since it stages through the background's hasher.
  function registerThemeServer(bb, shared) {
    return registerTheme(bb, shared);
  },
  registerGenuiServer,
];
