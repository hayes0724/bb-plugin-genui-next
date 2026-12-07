// How a component's resolved style draws: the classes each style value gives
// the native views. App side.
//
// The active-set answer resolves each callable component's style
// (`style.perComponent`, only the leaves its contract supports). The fence
// hands that map down through FenceLookContext, apart from the library, so a
// style edit re-renders the views without rebuilding it. A leaf the
// component does not support draws as its default, so the defaults below
// are the views' look with no style set.
//
// Every drawn view says which values it applied in `data-gnx-look`
// ("density=compact border=strong"), so tests and the live probe can tell a
// style edit reached it.
import { createContext } from "react";
import { STYLE_DEFAULTS, STYLE_LEAF_NAMES, type StyleLeaf, type StyleValue } from "../schema";

/** One component's resolved style: the supported leaves only. */
export type Look = Readonly<Partial<Record<string, string>>>;

/** Each callable component's look, by contract ID. */
export const FenceLookContext = createContext<Readonly<Record<string, Look>>>({});

/** The value `leaf` draws with: the component's own, else the default. */
export function valueOf<Leaf extends StyleLeaf>(look: Look | undefined, leaf: Leaf): StyleValue<Leaf> {
  const value = look?.[leaf];
  return (value ?? STYLE_DEFAULTS[leaf]) as StyleValue<Leaf>;
}

/** `data-gnx-look`: the leaves the component applied, in leaf order, or undefined with none. */
export function lookAttribute(look: Look | undefined): string | undefined {
  if (look === undefined) return undefined;
  const parts = STYLE_LEAF_NAMES.filter((leaf) => look[leaf] !== undefined).map((leaf) => `${leaf}=${look[leaf]}`);
  return parts.length === 0 ? undefined : parts.join(" ");
}

type Classes<Leaf extends StyleLeaf> = Readonly<Record<StyleValue<Leaf>, string>>;

/** Generated row padding (density). */
export const PADDING: Classes<"density"> = { compact: "p-2", comfortable: "p-3", roomy: "p-5" };
/** Gaps between generated rows (density). */
export const GAP: Classes<"density"> = { compact: "gap-1", comfortable: "gap-2", roomy: "gap-4" };
/** A card's corners: BB's radius, or a fixed small or medium one. */
export const CARD_RADIUS: Classes<"radius"> = { inherit: "rounded-lg", small: "rounded-[3px]", medium: "rounded-[10px]" };
/** A control's corners; `inherit` keeps the control's own BB radius. */
export const CONTROL_RADIUS: Classes<"radius"> = { inherit: "", small: "rounded-[3px]", medium: "rounded-[10px]" };
/** A card's fill and elevation. */
export const SURFACE: Classes<"surface"> = { flat: "bg-card", raised: "bg-card shadow-md" };
/** A card's or row's outline. */
export const CARD_BORDER: Classes<"border"> = { none: "border-transparent", subtle: "border-border", strong: "border-foreground/50" };
/** An input's or button's outline; `subtle` keeps the control's own. */
export const CONTROL_BORDER: Classes<"border"> = { none: "border-transparent", subtle: "", strong: "border-foreground/50" };
/** A range input's highlight. */
export const ACCENT: Classes<"accent"> = { neutral: "accent-foreground", primary: "accent-primary" };
