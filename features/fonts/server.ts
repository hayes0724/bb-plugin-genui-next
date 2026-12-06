// Fonts feature, server side: the /fonts/file route. Font bytes live in the
// plugin's SQLite database (store.ts); the library's RPC and CLI arrive with
// the fonts settings. Theme presets reach the store through stage.ts and
// promote.ts, which theme sync calls; nothing here registers them.
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import type { ServerFeatureRegistration } from "../server";
import { serveFont } from "./route";

export function registerFontsServer(bb: BbPluginApi): ServerFeatureRegistration {
  const db = bb.storage.database();
  const fontRoute = (context: {
    req: { query(name: string): string | undefined; header(name: string): string | undefined; method: string };
  }) =>
    serveFont(db, {
      content: context.req.query("content"),
      method: context.req.method,
      ifNoneMatch: context.req.header("if-none-match") ?? null,
    });
  // The default auth: only this bb's own pages may fetch a font.
  bb.http.route("GET", "/fonts/file", fontRoute);
  bb.http.route("HEAD", "/fonts/file", fontRoute);
  return { commands: {} };
}
