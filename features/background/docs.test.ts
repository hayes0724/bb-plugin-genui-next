import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";
import plugin from "../../server";
import { serverFeatures } from "../server";
import { leafValuesText } from "../contract/descriptor";
import { backgroundSettings } from "./model";

const read = (path: string) => readFileSync(new URL(`../../${path}`, import.meta.url), "utf8");
const skill = read("skills/genui-next/SKILL.md");
const readme = read("README.md");
/** Feature names, from the registry: `registerBackgroundServer` → `background`. */
const FEATURES = serverFeatures.map((register) =>
  register.name.replace(/^register(\w+)Server$/, "$1").toLowerCase(),
);

/** The commands with no feature group. */
const ROOT_COMMANDS = ["bb genui-next status", "bb genui-next reset"];

describe("skills/genui-next/SKILL.md", () => {
  it("documents every setting with its values and default, as the descriptors give them", () => {
    for (const leaf of backgroundSettings.list) {
      const row = skill.split("\n").find((line) => line.startsWith(`| \`${leaf.key}\``));
      expect(row, `a settings row for ${leaf.key}`).toBeDefined();
      expect(row, `${leaf.key}'s values and default`).toContain(
        `| \`${leaf.key}\` | ${leafValuesText(leaf)} | \`${String(leaf.default)}\` |`,
      );
    }
  });

  it("documents every registered CLI command", async () => {
    const host = createFakePluginHost({ pluginId: "genui-next" });
    await plugin(host.bb);
    const commands = host.harness.registrations.cli?.commands ?? [];
    expect(commands.length).toBeGreaterThanOrEqual(9);
    for (const command of commands) {
      // `name` is a slug; `usage` is the invocation: `bb genui-next background use <entry> [--json]`,
      // or with a command group, `bb genui-next genui library import [files...]`.
      const path = command.usage.replace(/\s+[[<].*$/, "");
      // The root commands span every feature: `bb genui-next status` and `bb genui-next reset`.
      if (!ROOT_COMMANDS.includes(path)) {
        const [, feature] = /^bb genui-next (\w+)(?: \w+){1,2}$/.exec(path) ?? [];
        expect(FEATURES, path).toContain(feature);
      }
      expect(skill, `the skill mentions \`${path}\``).toContain(`\`${path}`);
    }
    await host.harness.lifecycle.dispose();
  });

  it("documents every error code the CLI can raise", () => {
    for (const code of [
      "invalid_url",
      "blocked_host",
      "fetch_failed",
      "timeout",
      "too_large",
      "unsupported_type",
      "library_full",
      "not_found",
      "ambiguous",
      "unknown_key",
      "invalid",
    ]) {
      expect(skill, code).toContain(`| \`${code}\``);
    }
  });

  it("has the frontmatter a skill needs", () => {
    expect(skill).toMatch(/^---\nname: genui-next\ndescription: .+\n---\n/);
  });
});

describe("README.md", () => {
  it("states the feature-module convention and the CLI shape", () => {
    expect(readme).toContain("features/<name>/");
    expect(readme).toContain("registerXServer(bb)");
    expect(readme).toContain("registerXApp(app)");
    expect(readme).toContain("bb genui-next <feature> <command>");
    expect(readme).toContain("serverFeatures");
    expect(readme).toContain("appFeatures");
  });

  it("links only screenshots that exist", () => {
    const links = [...readme.matchAll(/\]\((docs\/screenshots\/[^)]+)\)/g)].map((match) => match[1]!);
    for (const link of links) expect(() => readFileSync(new URL(`../../${link}`, import.meta.url))).not.toThrow();
  });

  it("names every browser script that exists", () => {
    for (const script of ["perf.js", "policy.js", "roundtrip.js"]) {
      expect(readme).toContain(script);
      expect(() => readFileSync(new URL(`../../test/browser/${script}`, import.meta.url))).not.toThrow();
    }
  });
});
