// What the settings shell shares with its detail views: the views it hosts,
// opening one at a setting, and what the Theme view had on screen so a return
// restores it. Browser-safe; no SDK imports.
import { createContext, useContext, type ComponentType } from "react";
import type { Filter } from "../theme-view/rows";

/** One detail view of the plugin's settings area. Its id is the `editor` its settings groups name. */
export interface DetailView {
  id: string;
  /** The tab and picker label. */
  label: string;
  /** One line under the view's heading. */
  description?: string;
  component: ComponentType;
}

/** The Theme view's own state, kept by the shell while another view is shown. */
export interface ThemeMemory {
  filter: Filter;
  query: string;
  /** Per group owner, whether it is open; groups not listed use their default. */
  open: Record<string, boolean>;
  /** The paths of the rows shown, in order, when the view was left. */
  order: string[];
  /** The row whose action left for another view, restored on Back to Theme. */
  focusPath: string | null;
}

export interface ShellContextValue {
  views: readonly DetailView[];
  /** Opens `viewId` at the control for `path`, remembering `memory` for Back to Theme. */
  openAt(viewId: string, path: string, memory: ThemeMemory): void;
  /** What the Theme view had when it was left; `focus` is true only on Back to Theme. */
  memory: { value: ThemeMemory; focus: boolean } | null;
  /** The Theme view saves its state here on every change. */
  remember(memory: ThemeMemory): void;
  /** Called once a restored focus was placed, so a later tab switch does not move focus again. */
  restored(): void;
}

export const ShellContext = createContext<ShellContextValue | null>(null);

export const useShell = () => useContext(ShellContext);
