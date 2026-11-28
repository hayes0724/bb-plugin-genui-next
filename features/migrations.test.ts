import { readdirSync, readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { MIGRATIONS } from "./migrations";

const featureDirs = readdirSync(new URL("./", import.meta.url), { withFileTypes: true })
  .filter((entry) => entry.isDirectory())
  .map((entry) => entry.name);

describe("features/migrations.ts", () => {
  it("holds the background's six statements at indexes 0–5", () => {
    expect(MIGRATIONS).toHaveLength(6);
    expect(MIGRATIONS[0]).toMatch(/^CREATE TABLE background_media \(/);
    expect(MIGRATIONS[5]).toMatch(/^CREATE TRIGGER background_upload_cleanup /);
  });

  it("names every table and trigger after a feature", () => {
    for (const statement of MIGRATIONS) {
      const [, name] = /^(?:CREATE (?:TABLE|TRIGGER|INDEX)|DELETE FROM) (\w+)/.exec(statement) ?? [];
      expect(name, statement).toBeDefined();
      expect(featureDirs.some((feature) => name!.startsWith(`${feature}_`)), name).toBe(true);
    }
  });

  it("is the only place migrations run", () => {
    for (const feature of featureDirs) {
      for (const file of readdirSync(new URL(`./${feature}/`, import.meta.url))) {
        if (!/\.tsx?$/.test(file) || /\.test\.tsx?$/.test(file)) continue;
        const source = readFileSync(new URL(`./${feature}/${file}`, import.meta.url), "utf8");
        expect(source, `${feature}/${file}`).not.toContain("storage.migrate(");
      }
    }
  });
});
