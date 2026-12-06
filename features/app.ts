// The app-side feature registry; see features/server.ts for why it is separate.
// Root `app.tsx` loops over the array in order.
import type { PluginAppBuilder } from "@get-bb/plugin-sdk/app";
import { registerBackgroundApp } from "./background/app";
import { registerChatApp } from "./chat/app";
import { registerGenuiApp } from "./genui/app";

export type AppFeature = (app: PluginAppBuilder) => void;

export const appFeatures: readonly AppFeature[] = [registerBackgroundApp, registerChatApp, registerGenuiApp];
