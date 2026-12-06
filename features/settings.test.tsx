// @vitest-environment jsdom
// The settings contract, checked for every registered leaf: its default,
// refusal of invalid input on every entry point, a CLI write and an editor
// write that survive a reload and read back through another entry point, and
// a preset round trip. It also checks that each editor control matches its
// descriptor and that each write reaches its consuming surface, and keeps the
// vendored files under contract/ current; `npm run contract` regenerates them.
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { cleanup } from "@testing-library/react";
import { z } from "zod";
import {
  contractFiles,
  ENVELOPE_VERSION,
  invalidPresetCases,
  presetFromValues,
  presetJsonSchema,
  presetValidator,
  presetValues,
  staleContractFiles,
} from "./contract/contract";
import { defineSettings, invalidTexts, numberLeaf, type Leaf } from "./contract/descriptor";
import {
  expectLeafControl,
  expectReadings,
  loadSettingsHost,
  readLeafInEditor,
  reloadSettingsHost,
  renderSettingsEditor,
  samplesByPath,
  type SettingsHost,
  writeLeafInEditor,
} from "./contract/round-trip";
import { describeReading, neutralize, readSurface, type SurfaceReading } from "./contract/surface";
import { readPresetAnswer, type PresetContract } from "./contract/envelope";
import { presetAssets, presetContract, presetSections, settingsGroups } from "./settings";
import { settingsFixtures } from "./settings.fixtures";
import { serverFeatures } from "./server";
import { backgroundSettings } from "./background/model";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const CONTRACT_DIR = join(ROOT, "contract");

const hosts: SettingsHost[] = [];
const track = (host: SettingsHost) => {
  hosts.push(host);
  return host;
};
afterEach(async () => {
  cleanup();
  await Promise.all(hosts.splice(0).map((host) => host.harness.lifecycle.dispose()));
});

/** Every JSON file now under contract/, by repo-relative path; README.md is hand-written. */
function committedContract(): Record<string, string> {
  let names: string[];
  try {
    names = readdirSync(CONTRACT_DIR, { recursive: true, encoding: "utf8" });
  } catch {
    return {};
  }
  return Object.fromEntries(
    names
      .filter((name) => name.endsWith(".json"))
      .map((name) => [`contract/${name.split(sep).join("/")}`, readFileSync(join(CONTRACT_DIR, name), "utf8")]),
  );
}

const samples = samplesByPath(settingsFixtures);
const generated = () => contractFiles(settingsGroups, samples, presetAssets, presetSections);

describe("the settings registry", () => {
  it("has exactly one round-trip fixture per registered group", () => {
    expect(settingsFixtures.map((fixture) => fixture.group.owner).sort()).toEqual(
      settingsGroups.map((group) => group.owner).sort(),
    );
    for (const fixture of settingsFixtures) expect(settingsGroups).toContain(fixture.group);
  });

  it("gives every preset asset an owner among the registered groups", () => {
    const owners = settingsGroups.map((group) => group.owner);
    for (const asset of presetAssets) expect(owners, asset.key).toContain(asset.owner);
  });

  it("gives every leaf a sample that is valid, differs from the default and sits on its control's step", () => {
    for (const fixture of settingsFixtures) {
      expect(Object.keys(fixture.samples).sort(), fixture.group.owner).toEqual([...fixture.group.keys].sort());
      for (const leaf of fixture.group.list) {
        const sample = (fixture.samples as Record<string, unknown>)[leaf.key];
        expect(leaf.schema.safeParse(sample).success, leaf.path).toBe(true);
        expect(sample, leaf.path).not.toEqual(leaf.default);
        if (leaf.kind === "number") {
          const steps = ((sample as number) - leaf.min) / leaf.step;
          expect(Math.abs(steps - Math.round(steps)), leaf.path).toBeLessThan(1e-9);
        }
      }
    }
  });

  it("has a surface table row for every leaf and nothing else, and each leaf changes at least one reading", () => {
    for (const fixture of settingsFixtures) {
      const table = fixture.surface.readings as Record<string, readonly SurfaceReading[]>;
      expect(Object.keys(table).sort(), fixture.group.owner).toEqual([...fixture.group.keys].sort());
      for (const leaf of fixture.group.list) {
        const changed = table[leaf.key]!.filter((reading) => !Object.is(reading.atDefault, reading.atSample));
        expect(changed.length, `${leaf.path}: a reading that differs between the default and the sample`).toBeGreaterThan(0);
      }
    }
  });

  it("names a registered feature as each owner, once", () => {
    const features = serverFeatures.map((register) => register.name.replace(/^register(\w+)Server$/, "$1").toLowerCase());
    const owners = settingsGroups.map((group) => group.owner);
    expect(new Set(owners).size).toBe(owners.length);
    for (const owner of owners) expect(features).toContain(owner);
  });
});

describe("the vendored contract under contract/", () => {
  it("matches the registry (regenerate with `npm run contract`)", () => {
    const files = generated();
    if (process.env.GNX_WRITE_CONTRACT === "1") {
      for (const [path, text] of Object.entries(files)) {
        mkdirSync(dirname(join(ROOT, path)), { recursive: true });
        writeFileSync(join(ROOT, path), text);
      }
    }
    const stale = staleContractFiles(files, committedContract());
    expect(stale, `stale contract files; run \`npm run contract\` and commit: ${stale.join(", ")}`).toEqual([]);
  });

  it("goes stale when a descriptor changes", () => {
    const glass = backgroundSettings.leaves.glass;
    const changed = defineSettings({
      owner: backgroundSettings.owner,
      title: backgroundSettings.title,
      editor: backgroundSettings.editor,
      setCommand: (key, value) => backgroundSettings.command(key, value),
      leaves: {
        ...Object.fromEntries(backgroundSettings.list.map((leaf) => [leaf.key, leaf])),
        glass: numberLeaf({ label: glass.label, surface: glass.surface, min: 0, max: 0.9, step: glass.step, default: 0 }),
      },
    });
    const groups = settingsGroups.map((group) => (group === backgroundSettings ? changed : group));
    expect(staleContractFiles(contractFiles(groups, samples, presetAssets, presetSections), committedContract())).toContain(
      "contract/preset.schema.json",
    );
  });

  it("validates its own round-trip fixture and refuses each invalid case, as JSON Schema and as the engine's validator", () => {
    const files = committedContract();
    const fromJson = z.fromJSONSchema(JSON.parse(files["contract/preset.schema.json"]!));
    const envelopeFromJson = z.fromJSONSchema(JSON.parse(files["contract/preset-envelope.schema.json"]!));
    const validator = presetValidator(settingsGroups, presetAssets, presetSections);
    const roundTrip = JSON.parse(files["contract/fixtures/round-trip.json"]!);
    expect(fromJson.safeParse(roundTrip).success).toBe(true);
    expect(validator.safeParse(roundTrip).success).toBe(true);
    for (const asset of presetAssets) expect(roundTrip[asset.key], asset.key).toEqual(asset.example);
    const answer = { envelopeVersion: ENVELOPE_VERSION, themeId: roundTrip.themeId, status: "ok", preset: roundTrip };
    expect(envelopeFromJson.safeParse(answer).success).toBe(true);
    const invalid = JSON.parse(files["contract/fixtures/invalid.json"]!) as Array<{ path: string; preset: unknown }>;
    expect(invalid.length).toBeGreaterThan(0);
    for (const entry of invalid) {
      expect(fromJson.safeParse(entry.preset).success, entry.path).toBe(false);
      expect(validator.safeParse(entry.preset).success, entry.path).toBe(false);
    }
  });

  it("gives every consumer one contract with its sections, so a theme's generative-UI settings are read, not unsupported", () => {
    expect(presetContract).toEqual({ groups: settingsGroups, assets: presetAssets, sections: presetSections });
    const roundTrip = JSON.parse(committedContract()["contract/fixtures/round-trip.json"]!);
    const answer = { envelopeVersion: ENVELOPE_VERSION, themeId: roundTrip.themeId, status: "ok", preset: roundTrip };
    const reading = readPresetAnswer(presetContract, roundTrip.themeId, answer);
    expect(reading).toMatchObject({ status: "ok", unsupported: [] });
    if (reading.status !== "ok") throw new Error(reading.status);
    expect(Object.keys(reading.values).filter((path) => path.startsWith("genui."))).not.toEqual([]);
    // @ts-expect-error A contract without its sections would read a theme's generative-UI settings as unsupported.
    const partial: PresetContract = { groups: settingsGroups, assets: presetAssets };
    expect(partial).not.toHaveProperty("sections");
  });
});

for (const fixture of settingsFixtures) {
  const { group } = fixture;
  for (const leaf of group.list as readonly Leaf[]) {
    const sample = (fixture.samples as Record<string, unknown>)[leaf.key];

    describe(`settings leaf ${leaf.path}`, () => {
      it("starts at its default on a fresh install, over RPC and in the editor", async () => {
        const host = track(await loadSettingsHost());
        expect((group.defaults as Record<string, unknown>)[leaf.key]).toEqual(leaf.default);
        expect((await fixture.read(host))[leaf.key]).toEqual(leaf.default);
        const slot = await renderSettingsEditor(host, group);
        expect(readLeafInEditor(slot, leaf)).toEqual(leaf.default);
      });

      it("renders its editor control from the descriptor: label, hint, choices or bounds", async () => {
        const host = track(await loadSettingsHost());
        expectLeafControl(await renderSettingsEditor(host, group), leaf);
      });

      it(`changes its surface live (${leaf.surface}): the default, then the sample, and not with its rule disabled`, async () => {
        const host = track(await loadSettingsHost());
        const readings = (fixture.surface.readings as Record<string, readonly SurfaceReading[]>)[leaf.key]!;
        const mount = await fixture.surface.render(host);
        try {
          await expectReadings(readings, "atDefault");
          await fixture.apply(host, { [leaf.key]: sample });
          await mount.update();
          await expectReadings(readings, "atSample");
          // With the consuming rule disabled the surface no longer shows the
          // sample, so these readings come from the effect, not from an input.
          for (const reading of readings.filter((row) => "css" in row.read && !Object.is(row.atDefault, row.atSample))) {
            const restore = neutralize(reading);
            try {
              expect(readSurface(reading), describeReading(reading)).not.toEqual(reading.atSample);
            } finally {
              restore();
            }
          }
          await expectReadings(readings, "atSample");
        } finally {
          await mount.dispose();
        }
      });

      it("refuses invalid input from a preset, the settings RPC and the CLI, and keeps the stored value", async () => {
        const host = track(await loadSettingsHost());
        const validator = presetValidator(settingsGroups, presetAssets);
        const cases = invalidPresetCases(settingsGroups, presetAssets).filter((entry) => entry.path === leaf.path);
        expect(cases.length).toBeGreaterThan(0);
        for (const entry of cases) {
          expect(validator.safeParse(entry.preset).success, JSON.stringify(entry.value)).toBe(false);
          await expect(fixture.apply(host, { [leaf.key]: entry.value }), JSON.stringify(entry.value)).rejects.toThrow();
        }
        for (const text of invalidTexts(leaf)) {
          const result = await host.harness.behavior.runCli([...group.command(leaf.key, text), "--json"]);
          expect(result.exitCode, text).not.toBe(0);
          expect(JSON.parse(result.stdout), text).toMatchObject({ ok: false, error: { code: "invalid" } });
        }
        expect((await fixture.read(host))[leaf.key]).toEqual(leaf.default);
      });

      it("takes a CLI write that survives a reload and shows in the editor", async () => {
        let host = track(await loadSettingsHost());
        const result = await host.harness.behavior.runCli([...group.command(leaf.key, String(sample)), "--json"]);
        expect(result.exitCode, result.stdout).toBe(0);
        host = track(await reloadSettingsHost(host));
        const slot = await renderSettingsEditor(host, group);
        expect(readLeafInEditor(slot, leaf)).toEqual(sample);
        expect((await fixture.read(host))[leaf.key]).toEqual(sample);
      });

      it("takes an editor write that survives a reload and reads back over RPC and the CLI", async () => {
        let host = track(await loadSettingsHost());
        const slot = await renderSettingsEditor(host, group);
        await writeLeafInEditor(slot, leaf, sample, async () => (await fixture.read(host))[leaf.key]);
        cleanup();
        host = track(await reloadSettingsHost(host));
        expect((await fixture.read(host))[leaf.key]).toEqual(sample);
        expect((await fixture.readCli(host))[leaf.key]).toEqual(sample);
      });

      it("round-trips through a preset: validate, apply, reload, read back the same preset", async () => {
        const preset = presetFromValues(settingsGroups, "round-trip", { [leaf.path]: sample });
        const parsed = presetValidator(settingsGroups).parse(JSON.parse(JSON.stringify(preset)));
        expect(z.fromJSONSchema(presetJsonSchema(settingsGroups) as never).safeParse(parsed).success).toBe(true);
        const patch = presetValues(settingsGroups, parsed)[group.owner];
        expect(patch).toEqual({ [leaf.key]: sample });

        let host = track(await loadSettingsHost());
        await fixture.apply(host, patch!);
        host = track(await reloadSettingsHost(host));
        const stored = await fixture.read(host);
        expect(presetFromValues(settingsGroups, "round-trip", { [leaf.path]: stored[leaf.key] })).toEqual(preset);
      });
    });
  }
}
