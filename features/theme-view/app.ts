// The Theme view as the settings shell's first detail view.
import type { DetailView } from "../shell/context";
import { ThemeView } from "./view";

export const themeView: DetailView = { id: "theme", label: "Theme", component: ThemeView };
