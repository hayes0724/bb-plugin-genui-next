// The theme's side of `preset.get`: one answer per local theme id, checked
// against the contract the theme vendors. Invalid installed data never throws
// and never stops the theme from loading (BB applies its palette CSS from the
// manifest either way): that id answers `unavailable` with the path at fault,
// and every other id the package supplies still answers.
//
// Shared by the server and the app bundle: no Node or SDK runtime imports.
import type { z } from "zod";
import { ENVELOPE_VERSION, presetValidator, type PresetEnvelope } from "./contract";
import type { PresetContract } from "./envelope";

/** A zod issue's dotted path; for an unknown key, the key's own path. */
export function issuePath(issue: z.core.$ZodIssue): string {
  const path = issue.path.map(String);
  if (issue.code === "unrecognized_keys" && issue.keys.length > 0) path.push(issue.keys[0]!);
  return path.join(".");
}

/**
 * The answer for `themeId`. `installed` holds each supplied local id's parsed
 * preset data, or null for a theme without a preset.
 */
export function answerPresetGet(
  contract: PresetContract,
  installed: Readonly<Record<string, unknown>>,
  themeId: string,
): PresetEnvelope {
  const base = { envelopeVersion: ENVELOPE_VERSION, themeId } as const;
  if (!Object.hasOwn(installed, themeId) || installed[themeId] === undefined) {
    return { ...base, status: "unavailable", reason: "unknown_theme", message: `This package supplies no theme ${themeId}.` };
  }
  const data = installed[themeId];
  if (data === null) return { ...base, status: "none" };
  const result = presetValidator(contract.groups, contract.assets, contract.sections).safeParse(data);
  if (!result.success) {
    const issue = result.error.issues[0]!;
    const path = issuePath(issue);
    return {
      ...base,
      status: "unavailable",
      reason: "invalid_preset",
      ...(path === "" ? {} : { path }),
      message: `${path === "" ? "The preset" : path}: ${issue.message}`,
    };
  }
  if (result.data.themeId !== themeId) {
    return {
      ...base,
      status: "unavailable",
      reason: "theme_mismatch",
      path: "themeId",
      message: `The preset filed under ${themeId} names ${result.data.themeId}.`,
    };
  }
  return { ...base, status: "ok", preset: result.data };
}
