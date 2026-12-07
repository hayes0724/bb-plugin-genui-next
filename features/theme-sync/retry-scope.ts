// `theme retry PATH` (spec, command table): which of the current theme's
// assets one setting or asset names. PATH is an asset reference id as
// `theme status` lists them (`clip`, `fonts/<i>/<j>`), or a setting those
// assets feed: `background.media` (the clip), `fonts.library` (every font
// file) or a font role (the files of the family it resolves to). Retry then
// reads again only those of them that failed. Server only by use.
import type { AppearanceView } from "../appearance/store";
import { LIBRARY_PATH } from "../fonts/model";

const FONT_ROLES = new Set(["fonts.sans", "fonts.mono", "fonts.terminal"]);

export type RetryScope = { ok: true; ids: string[] } | { ok: false; message: string };

export function retryScope(view: AppearanceView, path: string): RetryScope {
  const activation = view.activation;
  if (activation === null || activation.failure !== undefined) {
    return {
      ok: false,
      message:
        activation === null
          ? "The current palette has no theme assets to retry."
          : `The theme itself could not be read (${activation.failure!.reason}); run \`theme retry\` without a path to read it again.`,
    };
  }
  const ids = Object.keys(activation.assets ?? {});
  const fonts = ids.filter((id) => id.startsWith("fonts/"));
  let scoped: string[] = [];
  if (ids.includes(path)) scoped = [path];
  else if (path === "background.media") scoped = ids.filter((id) => id === "clip");
  else if (path === LIBRARY_PATH) scoped = fonts;
  else if (FONT_ROLES.has(path)) {
    const declared = view.layers.preset?.[LIBRARY_PATH];
    const family = view.values[path];
    const index = Array.isArray(declared) ? declared.findIndex((entry) => (entry as { family?: unknown }).family === family) : -1;
    if (index >= 0) scoped = fonts.filter((id) => id.startsWith(`fonts/${index}/`));
  }
  if (scoped.length === 0) {
    return {
      ok: false,
      message: `${path} names none of the current theme's assets (${ids.length === 0 ? "it has none" : ids.join(", ")}). Name an asset as \`theme status\` lists it, or a setting one feeds: background.media, ${LIBRARY_PATH} or a font role.`,
    };
  }
  return { ok: true, ids: scoped };
}
