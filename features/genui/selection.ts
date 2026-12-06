// From resolved appearance values to the resolver's Selection. Shared by the
// server and the app bundle, so both resolve the same active set from the
// same view.
import type { Selection } from "./active-set";
import {
  BINDINGS_PREFIX,
  COMPONENTS_PREFIX,
  COMPONENT_STYLE_PREFIX,
  LIBRARIES_PATH,
  splitComponentStyleKey,
  stylePath,
} from "./paths";
import { STYLE_LEAF_NAMES, type StyleValues } from "./schema";

/**
 * The selection a resolved view holds. Values are already validated by the
 * store (an invalid entry falls through to the layer below), so this only
 * regroups them by path.
 */
export function selectionFromValues(values: Readonly<Record<string, unknown>>): Selection {
  const components: Record<string, boolean> = {};
  const bindings: Record<string, string> = {};
  const styled: Record<string, StyleValues> = {};
  for (const [path, value] of Object.entries(values)) {
    if (path.startsWith(COMPONENTS_PREFIX)) components[path.slice(COMPONENTS_PREFIX.length)] = value as boolean;
    else if (path.startsWith(BINDINGS_PREFIX)) bindings[path.slice(BINDINGS_PREFIX.length)] = value as string;
    else if (path.startsWith(COMPONENT_STYLE_PREFIX)) {
      const key = splitComponentStyleKey(path.slice(COMPONENT_STYLE_PREFIX.length));
      if (key !== null) (styled[key.id] ??= {})[key.leaf] = value as never;
    }
  }
  const shared: StyleValues = {};
  for (const leaf of STYLE_LEAF_NAMES) {
    const value = values[stylePath(leaf)];
    if (value !== undefined) shared[leaf] = value as never;
  }
  return {
    packs: [...((values[LIBRARIES_PATH] as readonly string[] | undefined) ?? [])],
    components,
    bindings,
    style: { shared, components: styled },
  };
}
