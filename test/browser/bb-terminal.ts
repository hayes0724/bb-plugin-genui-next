// BB 0.51's thread with its right panel open on the terminal tab (terminal.open), with the panel's
// toggles working as BB's do, for the probes that open the terminal (leaf-parity, fonts).
import { BB, bbPage, type Edit } from "./bb-page";

/** The captured terminal tab's title. */
export const TERMINAL_TAB = "bash";

/**
 * Loads terminal.open: Hide (inside the panel) shuts the panel, taking it out with its toolbar and
 * terminal, and Show (outside it) opens it again. `shut` starts it shut; `hideFirst` puts Show after
 * the panel, so Hide comes first in the page. Returns the panel.
 */
export function terminalPage(edits: Edit[] = [], { shut = false, hideFirst = false } = {}): Element {
  bbPage("terminal.open", edits);
  const panel = document.querySelector(BB.secondaryPanel!.css)!;
  const [parent, next] = [panel.parentElement!, panel.nextSibling];
  const show = document.querySelector<HTMLElement>(BB.rightPanelShow!.css)!;
  show.addEventListener("click", () => panel.isConnected || parent.insertBefore(panel, next));
  panel.querySelector<HTMLElement>(BB.rightPanelToggle!.css)!.addEventListener("click", () => panel.remove());
  if (shut) panel.remove();
  if (hideFirst) panel.after(show);
  return panel;
}
