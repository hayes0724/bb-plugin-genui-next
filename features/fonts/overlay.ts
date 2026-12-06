// The framework-free font overlay controller. No React and no SDK (design §4
// and §5). It owns two elements in `<head>`, both marked `data-gnx-fonts`:
// the faces (`@font-face` per face of a used set) and the token rule. Together
// they equal composeFontCss(snapshot, BB's stacks).
//
// The two inputs change on their own. A snapshot arrives through `apply`, in
// commit order (the caller's synced read). BB's stacks change with the palette
// and the light or dark mode, and with Appearance's hover previews, which
// commit nothing. So they are re-read from the page:
//
// - at the first apply that needs them;
// - when `<head>` gains, loses or changes a `<style>` whose text holds
//   `--font-`, or gains or loses a stylesheet `<link>`;
// - when `<html>` changes an attribute other than `data-gnx-*`;
// - when `prefers-color-scheme` changes.
//
// Our own elements, and every `data-gnx-*` element and attribute the other
// features own, never trigger a read: a read costs two style recalculations.
// Reads are coalesced to one per animation frame, and each element's text is
// written only when it changes, so our own writes cannot loop back.
//
// A stack is read with the token rule taken out of the page and put back in
// the same task, so no frame is painted without it and the read sees BB's
// value only. The faces stay in place, so a read never reloads a font.
// stripAliases is a second guard against our alias leaking into a read.
import { composeFontCss, stripAliases, type BbStacks } from "./compose";
import { FONT_ROLES, ROLE_TOKENS, type FontRole, type RoleResolution } from "./model";

export interface FontOverlayState {
  enabled: boolean;
  roles: Readonly<Record<FontRole, RoleResolution>>;
}

export interface FontOverlay {
  apply(state: FontOverlayState): void;
  /** Removes both elements, the observer, the media listener and a pending frame. */
  dispose(): void;
}

/** Marks the overlay's elements; the value names the part, `faces` or `tokens`. */
export const FONTS_ATTRIBUTE = "data-gnx-fonts";
const MARKER_PREFIX = "data-gnx";

const hasOwnerMark = (element: Element) => element.getAttributeNames().some((name) => name.startsWith(MARKER_PREFIX));
const mentionsFonts = (text: string | null | undefined) => (text ?? "").includes("--font-");
const isStylesheetLink = (node: Node) => node instanceof HTMLLinkElement && node.relList.contains("stylesheet");

export function createFontOverlay(): FontOverlay {
  const root = document.documentElement;
  const parts: { faces: HTMLStyleElement | null; tokens: HTMLStyleElement | null } = { faces: null, tokens: null };
  let state: FontOverlayState | null = null;
  let stacks: BbStacks | null = null;
  let frame: number | null = null;
  let disposed = false;

  /** BB's stacks, read with our token rule out of the page. */
  function readStacks(): BbStacks {
    const tokens = parts.tokens;
    const next = tokens?.nextSibling ?? null;
    tokens?.remove();
    try {
      const style = getComputedStyle(root);
      return Object.fromEntries(FONT_ROLES.map((role) => [role, stripAliases(style.getPropertyValue(ROLE_TOKENS[role]))])) as BbStacks;
    } finally {
      if (tokens !== null) document.head.insertBefore(tokens, next !== null && next.parentNode === document.head ? next : null);
    }
  }

  /** Whether the state changes anything, so BB's stacks are needed at all. */
  const needsStacks = () => state !== null && state.enabled && FONT_ROLES.some((role) => state!.roles[role].kind !== "bb");

  function write(part: "faces" | "tokens", text: string | null): void {
    if (text === null || text === "") {
      parts[part]?.remove();
      parts[part] = null;
      return;
    }
    let element = parts[part];
    if (element === null) {
      element = document.createElement("style");
      element.setAttribute(FONTS_ATTRIBUTE, part);
      // The faces go first, so the token rule that names their alias follows them.
      document.head.insertBefore(element, part === "faces" && parts.tokens !== null ? parts.tokens : null);
      parts[part] = element;
    }
    if (element.textContent !== text) element.textContent = text;
  }

  function render(): void {
    const css = state === null || stacks === null ? null : composeFontCss({ ...state, stacks });
    write("faces", css?.faces ?? null);
    write("tokens", css?.tokens ?? null);
  }

  function refresh(): void {
    frame = null;
    if (disposed) return;
    if (!needsStacks()) {
      // Read again when a role next needs them; until then the page is BB's own.
      stacks = null;
      return;
    }
    const read = readStacks();
    if (stacks !== null && FONT_ROLES.every((role) => read[role] === stacks![role])) return;
    stacks = read;
    render();
  }

  function schedule(): void {
    if (disposed || frame !== null) return;
    frame = requestAnimationFrame(refresh);
  }

  const ours = (node: Node) =>
    [parts.faces, parts.tokens].some((element) => element !== null && (node === element || element.contains(node))) ||
    (node instanceof Element && node.hasAttribute(FONTS_ATTRIBUTE));

  function relevant(record: MutationRecord): boolean {
    if (ours(record.target)) return false;
    if (record.type === "attributes") {
      return record.target === root && !(record.attributeName ?? "").startsWith(MARKER_PREFIX);
    }
    const style = record.target instanceof Element ? record.target : record.target.parentElement;
    if (record.type === "characterData") {
      return style instanceof HTMLStyleElement && !hasOwnerMark(style) && (mentionsFonts(style.textContent) || mentionsFonts(record.oldValue));
    }
    // childList: a style's text replaced, or a sheet added to or removed from <head>.
    if (style instanceof HTMLStyleElement) {
      if (hasOwnerMark(style)) return false;
      return mentionsFonts(style.textContent) || [...record.removedNodes].some((node) => mentionsFonts(node.textContent));
    }
    return [...record.addedNodes, ...record.removedNodes].some((node) => {
      if (ours(node)) return false;
      if (node instanceof HTMLStyleElement) return !hasOwnerMark(node) && mentionsFonts(node.textContent);
      return isStylesheetLink(node) && !hasOwnerMark(node as Element);
    });
  }

  const observer = new MutationObserver((records) => {
    if (records.some(relevant)) schedule();
  });
  observer.observe(document.head, { childList: true, subtree: true, characterData: true, characterDataOldValue: true });
  observer.observe(root, { attributes: true });

  const scheme = typeof window.matchMedia === "function" ? window.matchMedia("(prefers-color-scheme: dark)") : null;
  scheme?.addEventListener("change", schedule);

  return {
    apply(next) {
      if (disposed) return;
      state = next;
      if (needsStacks() && stacks === null) stacks = readStacks();
      render();
    },
    dispose() {
      disposed = true;
      observer.disconnect();
      scheme?.removeEventListener("change", schedule);
      if (frame !== null) cancelAnimationFrame(frame);
      frame = null;
      parts.faces?.remove();
      parts.tokens?.remove();
      parts.faces = null;
      parts.tokens = null;
    },
  };
}
