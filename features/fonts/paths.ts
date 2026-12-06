// The fonts feature's appearance paths (design §6). The roles and the switch
// are settings leaves; `fonts.library` is what a theme's preset declares: the
// families it ships, each a system family or a list of files by content.
// It is themed and not a slot: a declared file that is missing leaves its
// family to resolve against the library and the device, never a lower layer.
import type { PathSpec } from "../appearance/store";
import { LIBRARY_PATH, libraryDeclarationSchema } from "./model";

export const fontsLibraryPath: PathSpec = { path: LIBRARY_PATH, schema: libraryDeclarationSchema, default: null };

/** The fonts paths that are not settings leaves; settings.ts lists the leaves with every group's. */
export const fontsPaths: readonly PathSpec[] = [fontsLibraryPath];
