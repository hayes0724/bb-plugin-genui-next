// The Theme view's row model: what each row shows (theme value, in use,
// source), which filter counts it, what its reset does, and which paths each
// reset scope sends. Pure; the view renders exactly this.
import { describe, expect, it } from "vitest";
import { themeStatusSchema } from "../theme-sync/model";
import { APPLYING, EDITED, FALLBACK, PLAIN, THEME_FIXTURES } from "./fixtures";
import { buildModel, filterGroups, filterProblems, focusAfter, headerOf, resetPlan, type Row, type ThemeModel } from "./rows";

const row = (model: ThemeModel, path: string): Row => {
  const found = model.groups.flatMap((group) => group.rows).find((candidate) => candidate.path === path);
  if (found === undefined) throw new Error(`no row ${path}`);
  return found;
};
const shown = (model: ThemeModel, filter: Parameters<typeof filterGroups>[1], query = "") =>
  filterGroups(model, filter, query).flatMap((group) => group.rows.map((r) => r.path));

describe("fixtures", () => {
  it.each(Object.entries(THEME_FIXTURES))("%s is a theme.status answer", (_name, fixture) => {
    expect(themeStatusSchema.safeParse(fixture).success).toBe(true);
  });
});

describe("rows: theme value, in use and source", () => {
  it("edited: an edit over a preset shows both values and offers the theme's", () => {
    const glass = row(buildModel(EDITED), "background.glass");
    expect(glass).toMatchObject({ label: "Glass", owner: "background", editor: "background", themeValue: "50%", inUse: "20%", source: "edit", sourceLabel: "Your edit" });
    expect(glass.reset).toEqual({ label: "Use 50%", name: "Glass: use 50%, the theme value", revealed: "50%" });
  });

  it("edited: a key the preset omits shows a dash, and its reset reveals the default", () => {
    const fit = row(buildModel(EDITED), "background.fit");
    expect(fit).toMatchObject({ themeValue: "—", inUse: "Contain", sourceLabel: "Your edit" });
    expect(fit.reset).toMatchObject({ label: "Use Cover", name: "Fit: use Cover, the default" });
  });

  it("edited: preset, default and personal rows; a personal choice resets to the theme's suggestion", () => {
    const model = buildModel(EDITED);
    expect(row(model, "chat.codeChips")).toMatchObject({ themeValue: "Off", inUse: "Off", sourceLabel: "Theme", reset: null });
    expect(row(model, "background.opacity")).toMatchObject({ themeValue: "—", inUse: "100%", sourceLabel: "Default", reset: null });
    expect(row(model, "genui.style.density")).toMatchObject({ label: "Density", owner: "genui", editor: null, inUse: "compact", sourceLabel: "Theme" });
    const libraries = row(model, "genui.libraries");
    expect(libraries).toMatchObject({ themeValue: "core, reports", inUse: "core", sourceLabel: "Your setting" });
    expect(libraries.reset).toMatchObject({ label: "Use core, reports", name: "Libraries: use core, reports, the theme value" });
    expect(row(model, "genui.components.core/card@1")).toMatchObject({ label: "Components › core/card@1", themeValue: "Off", inUse: "On", sourceLabel: "Your edit" });
  });

  it("plain: no theme values; a personal setting resets to its default, and a folded one says where it came from", () => {
    const model = buildModel(PLAIN);
    const glass = row(model, "background.glass");
    expect(glass).toMatchObject({ themeValue: "—", inUse: "30%", sourceLabel: "Your setting" });
    expect(glass.reset).toEqual({ label: "Reset setting", name: "Glass: reset to the default, 0%", revealed: "0%" });
    expect(row(model, "background.opacity")).toMatchObject({ sourceLabel: "Your setting", keptFrom: "acme-themes:plugin:acme-themes:rain" });
    expect(row(model, "background.enabled")).toMatchObject({ sourceLabel: "Default", reset: null });
  });

  it("fallback: the row shows requested, effective and reason, and needs attention", () => {
    const media = row(buildModel(FALLBACK), "background.media");
    expect(media).toMatchObject({
      label: "Media",
      inUse: "None",
      source: "fallback",
      sourceLabel: "Fallback",
      requested: "https://example.com/rain.webm",
      reason: "The theme's media could not be imported.",
      attention: true,
      reset: null,
    });
  });

  it("groups follow the registry order; a group opens on first visit only for what the person set or a problem", () => {
    expect(buildModel(EDITED).groups.map((group) => [group.owner, group.title, group.open])).toEqual([
      ["background", "Background", true],
      ["chat", "Chat", false],
      ["genui", "Generative UI", true],
    ]);
    expect(buildModel(PLAIN).groups.map((group) => [group.owner, group.open])).toEqual([
      ["background", true],
      ["chat", false],
      ["genui", false],
    ]);
    expect(buildModel(FALLBACK).groups.map((group) => [group.owner, group.open])).toEqual([
      ["background", true],
      ["chat", false],
    ]);
  });
});

describe("filters and counts", () => {
  it("counts each filter independently of the one selected", () => {
    expect(buildModel(EDITED).counts).toEqual({ all: 8, theme: 3, edits: 4, defaults: 1, attention: 0 });
    expect(buildModel(FALLBACK).counts).toEqual({ all: 4, theme: 2, edits: 0, defaults: 1, attention: 2 });
  });

  it("filters rows, and search matches label, group and path", () => {
    const model = buildModel(EDITED);
    expect(shown(model, "edits")).toEqual(["background.glass", "background.fit", "genui.libraries", "genui.components.core/card@1"]);
    expect(shown(model, "all", "glass")).toEqual(["background.glass"]);
    expect(shown(model, "all", "generative")).toEqual(["genui.libraries", "genui.style.density", "genui.components.core/card@1"]);
    expect(shown(model, "theme", "chat.code")).toEqual(["chat.codeChips"]);
    expect(filterGroups(model, "defaults", "chat")).toEqual([]);
  });

  it("an unsupported key counts under Needs attention, beside the fallback row", () => {
    const model = buildModel(FALLBACK);
    expect(model.problems).toEqual([{ path: "chat.sparkles", message: "Unsupported in this version" }]);
    expect(shown(model, "attention")).toEqual(["background.media"]);
  });

  it("search finds a problem by its exact path, part of it, or its message; filters other than all and attention hide problems", () => {
    const model = buildModel(FALLBACK);
    const problem = { path: "chat.sparkles", message: "Unsupported in this version" };
    expect(filterProblems(model, "all", "")).toEqual([problem]);
    expect(filterProblems(model, "attention", "")).toEqual([problem]);
    expect(filterProblems(model, "attention", "chat.sparkles")).toEqual([problem]);
    expect(filterProblems(model, "all", " Sparkles ")).toEqual([problem]);
    expect(filterProblems(model, "attention", "unsupported")).toEqual([problem]);
    expect(filterProblems(model, "all", "glass")).toEqual([]);
    expect(filterProblems(model, "edits", "")).toEqual([]);
    expect(filterProblems(model, "theme", "chat.sparkles")).toEqual([]);
  });
});

describe("reset scopes", () => {
  it("one setting: its path", () => {
    expect(resetPlan(buildModel(EDITED), { kind: "row", path: "background.glass" })).toMatchObject({ paths: ["background.glass"] });
  });

  it("a group under a preset: only its edits, never a personal choice", () => {
    const plan = resetPlan(buildModel(EDITED), { kind: "group", owner: "genui" });
    expect(plan).toMatchObject({ paths: ["genui.components.core/card@1"], title: "Use theme values in Generative UI", action: "inherit" });
  });

  it("a group under a plain palette: every personal setting back to its default", () => {
    const plan = resetPlan(buildModel(PLAIN), { kind: "group", owner: "background" });
    expect(plan).toMatchObject({ paths: ["background.opacity", "background.glass"], title: "Reset Background to defaults", action: "inherit" });
  });

  it("Reset to theme: every edit in this activation, by reapply", () => {
    const plan = resetPlan(buildModel(EDITED), { kind: "all" });
    expect(plan).toMatchObject({ paths: ["background.glass", "background.fit", "genui.components.core/card@1"], title: "Reset to theme", action: "reapply" });
    expect(plan.rows.map((r) => r.label)).toEqual(["Glass", "Fit", "Components › core/card@1"]);
  });

  it("Reset to theme exists only under a preset", () => {
    expect(buildModel(PLAIN).canResetToTheme).toBe(false);
    expect(buildModel(EDITED).canResetToTheme).toBe(true);
  });
});

describe("focus after a row leaves the list", () => {
  it("moves to the next row, else the previous, else nowhere", () => {
    expect(focusAfter(["a", "b", "c"], "b", ["a", "c"])).toBe("c");
    expect(focusAfter(["a", "b", "c"], "c", ["a", "b"])).toBe("b");
    expect(focusAfter(["a", "b", "c"], "b", ["a", "b", "c"])).toBe("b");
    expect(focusAfter(["a"], "a", [])).toBeNull();
  });
});

describe("header", () => {
  const at = (ms: number) => new Date(ms).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });

  it("names the preset's plugin and apply time, or says the palette has none", () => {
    expect(headerOf(EDITED, "Rain")).toMatchObject({ title: "Rain", line: `Preset from acme-themes 1.2.0 · Applied ${at(EDITED.appliedAt!)}`, tone: "ok", retry: false });
    expect(headerOf(PLAIN, null)).toMatchObject({ title: "default", line: "Colours from BB · No preset", tone: "ok" });
  });

  it("says a run is in flight for the newly selected theme", () => {
    expect(headerOf(APPLYING, "Dusk")).toMatchObject({ title: "Dusk", line: "Applying Dusk…", tone: "busy", retry: false });
  });

  it("counts fallbacks, and offers Retry for a failure", () => {
    expect(headerOf(FALLBACK, "Rain").line).toBe(`Preset from acme-themes 1.2.0 · Applied ${at(FALLBACK.appliedAt!)} · Applied with 1 fallback`);
    const failed = { ...FALLBACK, phase: "failed" as const, reason: "timeout", message: "The theme did not answer preset.get in time." };
    expect(headerOf(failed, "Rain")).toMatchObject({ line: "Preset unavailable · The theme did not answer preset.get in time.", tone: "problem", retry: true });
  });
});
