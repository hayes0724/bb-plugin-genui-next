// Whether this device has a font family, measured (design §6). A sample is
// drawn in the family with each generic fallback behind it: a family the
// device lacks falls back, so every width equals the generic's own. A width
// that differs from its generic's shows the family drew it.
// document.fonts.check() cannot tell: it answers true when no face needs
// loading, which is also the case for a family nobody declared.
//
// Browser only. Null where nothing can be measured (no OffscreenCanvas).
const SAMPLE = "mmmmmmmmmmlli10OoWQ@#{}";
const GENERICS = ["monospace", "serif", "sans-serif"] as const;

export function familyPresent(family: string): boolean | null {
  if (typeof OffscreenCanvas !== "function") return null;
  const context = new OffscreenCanvas(1, 1).getContext("2d");
  if (context === null) return null;
  const width = (font: string) => {
    context.font = `72px ${font}`;
    return context.measureText(SAMPLE).width;
  };
  // The family passed familyError (format.ts): no quote or backslash to escape.
  return GENERICS.some((generic) => width(`"${family}", ${generic}`) !== width(generic));
}
