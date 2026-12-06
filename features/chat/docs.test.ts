// The chat docs against the descriptors: every chat setting is in the skill's
// table with its values and default, and the README names the feature's files.
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { leafValuesText } from "../contract/descriptor";
import { chatSettings } from "./model";

const read = (path: string) => readFileSync(new URL(`../../${path}`, import.meta.url), "utf8");
const skill = read("skills/genui-next/SKILL.md");
const readme = read("README.md");

describe("chat docs", () => {
  it("lists every chat setting in the skill with its values, default and the editor's hint word for word", () => {
    const section = skill.slice(skill.indexOf("## Chat"));
    for (const leaf of chatSettings.list) {
      const row = section.split("\n").find((line) => line.startsWith(`| \`${leaf.key}\``));
      expect(row, `a chat settings row for ${leaf.key}`).toBeDefined();
      expect(row).toContain(`| \`${leaf.key}\` | ${leafValuesText(leaf)} | \`${String(leaf.default)}\` | ${leaf.hint}`);
    }
  });

  it("describes the chat feature, its markers and the Beautiful UI credit in the README", () => {
    for (const text of ["## The chat feature", "features/chat/", "data-gnx-chat", "LICENSE-beautiful-ui", "Beautiful UI"]) {
      expect(readme.includes(text), text).toBe(true);
    }
  });
});
