// The font overlay's CSS, a pure function of the snapshot and BB's own font
// stacks (design §4). Browser-safe; no DOM.
//
// Each library role's faces are declared once per alias, in the order the
// server gave them (weight ranges before static weights). The tokens go in one
// unlayered `:root` rule marked !important: BB declares its tokens in
// `@layer theme`, and a palette overrides them in `:root`, `.light` or
// `.dark`, so an unlayered important declaration wins over both whatever the
// order of the sheets. A role that is BB's own is left out, so BB's value
// (a hover preview's included) shows unchanged.
import { genericFamily } from "./format";
import { FONT_ROLES, ROLE_TOKENS, type FontRole, type RoleFace, type RoleResolution } from "./model";

/** BB's value of each token, as read with this overlay's sheet off. */
export type BbStacks = Readonly<Record<FontRole, string>>;

const CSS_FORMAT: Readonly<Record<RoleFace["format"], string>> = {
  woff2: "woff2",
  woff: "woff",
  ttf: "truetype",
  otf: "opentype",
};

/** What a role falls back to when BB's stack reads empty. */
const GENERIC: Readonly<Record<FontRole, string>> = { sans: "sans-serif", mono: "monospace", terminal: "monospace" };

const ALIAS_ENTRY = /^"?gnx-font-[0-9a-f]+"?$/;

/** A stack without this overlay's aliases: what was read back, in case our own value leaked into it. */
export function stripAliases(stack: string): string {
  return stack
    .split(",")
    .map((entry) => entry.trim())
    .filter((entry) => entry !== "" && !ALIAS_ENTRY.test(entry))
    .join(", ");
}

function fontFace(alias: string, face: RoleFace): string {
  return `@font-face { font-family: "${alias}"; src: url("${face.url}") format("${CSS_FORMAT[face.format]}"); font-weight: ${face.weight}; font-style: ${face.style}; font-display: swap; }`;
}

/**
 * The overlay's two sheets: the faces, and the token rule. They are separate
 * elements so the token rule can be taken out to read BB's own stacks without
 * touching the faces, which would reload them. Null when there is nothing to
 * change.
 */
export function composeFontCss(input: {
  enabled: boolean;
  roles: Readonly<Record<FontRole, RoleResolution>>;
  stacks: BbStacks;
}): { faces: string; tokens: string } | null {
  if (!input.enabled) return null;
  const faces: string[] = [];
  const declared = new Set<string>();
  const tokens: string[] = [];
  for (const role of FONT_ROLES) {
    const resolution = input.roles[role];
    if (resolution.kind === "bb") continue;
    let first: string;
    if (resolution.kind === "library") {
      first = `"${resolution.alias}"`;
      if (!declared.has(resolution.alias)) {
        declared.add(resolution.alias);
        faces.push(...resolution.faces.map((face) => fontFace(resolution.alias, face)));
      }
    } else {
      // A generic keyword is unquoted, or it would name a family called "monospace".
      first = genericFamily(resolution.family) ?? `"${resolution.family}"`;
    }
    const stack = stripAliases(input.stacks[role]);
    tokens.push(`${ROLE_TOKENS[role]}: ${first}, ${stack === "" ? GENERIC[role] : stack} !important;`);
  }
  if (tokens.length === 0) return null;
  return { faces: faces.join("\n"), tokens: `:root { ${tokens.join(" ")} }` };
}
