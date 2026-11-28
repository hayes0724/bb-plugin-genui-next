// GenUI Next — frontend entry. Compiled by `bb plugin build` into dist/app.js. Each
// feature registers its slots through features/app.ts; this file only
// composes them.
import { definePluginApp } from "@get-bb/plugin-sdk/app";
import { appFeatures } from "./features/app";

export default definePluginApp((app) => {
  for (const registerFeature of appFeatures) registerFeature(app);
});
