import { readdirSync, readFileSync } from "node:fs";
import { afterEach, describe, expect, it } from "vitest";
import { MIGRATIONS } from "./migrations";
import {
  BASELINE_MIGRATIONS,
  BASELINE_SEED,
  expectSeedIntact,
  migrationListErrors,
  seedBaselineHost,
  upgradeHost,
  type UpgradeHost,
} from "./migrations-harness";

const featureDirs = readdirSync(new URL("./", import.meta.url), { withFileTypes: true })
  .filter((entry) => entry.isDirectory())
  .map((entry) => entry.name);

const hosts: UpgradeHost[] = [];
afterEach(async () => {
  await Promise.all(hosts.splice(0).map((host) => host.harness.lifecycle.dispose()));
});

/** Seeds a populated 0–5 database; the last host in a chain is disposed after the test. */
async function seeded() {
  const host = await seedBaselineHost();
  hosts.push(host);
  return host;
}

async function upgraded(host: UpgradeHost, migrations?: readonly string[]) {
  const next = await upgradeHost(host, migrations);
  hosts.splice(hosts.indexOf(host), 1, next);
  return next;
}

function appliedIds(host: UpgradeHost): number[] {
  return (
    host.bb.storage.database().prepare("SELECT id FROM _bb_migrations ORDER BY id").all() as {
      id: number;
    }[]
  ).map((row) => row.id);
}

function columns(host: UpgradeHost, table: string): string[] {
  return (
    host.bb.storage.database().prepare(`PRAGMA table_info(${table})`).all() as { name: string }[]
  ).map((row) => row.name);
}

// Stand-ins for future migrations. The probe name keeps them from colliding
// with a real migration appended later.
const ADD_COLUMN = "ALTER TABLE background_media ADD COLUMN upgrade_probe TEXT";
const ADD_INDEX = "CREATE INDEX background_media_upgrade_probe ON background_media (upgrade_probe)";

describe("features/migrations.ts", () => {
  it("keeps the background's statements at indexes 0–5 byte for byte", () => {
    expect(MIGRATIONS.length).toBeGreaterThanOrEqual(BASELINE_MIGRATIONS.length);
    BASELINE_MIGRATIONS.forEach((statement, index) => {
      expect(MIGRATIONS[index], `migration ${index}`).toBe(statement);
    });
  });

  it("passes the append-only guard", () => {
    expect(migrationListErrors(MIGRATIONS, featureDirs)).toEqual([]);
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

describe("append-only guard", () => {
  const features = ["background", "theme"];

  it("rejects any change to a statement at indexes 0–5", () => {
    BASELINE_MIGRATIONS.forEach((statement, index) => {
      for (const mutated of [`${statement} `, statement.replace(/\s+/, "  "), statement.toLowerCase()]) {
        const list = [...BASELINE_MIGRATIONS];
        list[index] = mutated;
        expect(migrationListErrors(list, features), `mutated ${index}`).toContainEqual(
          expect.stringContaining(`migration ${index}`),
        );
      }
    });
  });

  it("rejects a dropped, merged or reordered statement", () => {
    const dropped = BASELINE_MIGRATIONS.slice(0, 5);
    expect(migrationListErrors(dropped, features)).toContainEqual(expect.stringContaining("migration 5"));

    const merged = [...BASELINE_MIGRATIONS.slice(0, 4), `${BASELINE_MIGRATIONS[4]};\n${BASELINE_MIGRATIONS[5]}`];
    expect(migrationListErrors(merged, features).length).toBeGreaterThan(0);

    const reordered = [...BASELINE_MIGRATIONS];
    [reordered[1], reordered[2]] = [reordered[2]!, reordered[1]!];
    expect(migrationListErrors(reordered, features)).toEqual(
      expect.arrayContaining([expect.stringContaining("migration 1"), expect.stringContaining("migration 2")]),
    );
  });

  it("accepts valid appended statements, including ALTER TABLE", () => {
    const appended = [
      ...BASELINE_MIGRATIONS,
      ADD_COLUMN,
      ADD_INDEX,
      "CREATE TABLE IF NOT EXISTS theme_state (id INTEGER PRIMARY KEY, preset TEXT)",
      "CREATE UNIQUE INDEX IF NOT EXISTS theme_state_preset ON theme_state (preset)",
      "ALTER TABLE theme_state RENAME COLUMN preset TO preset_id",
      "ALTER TABLE theme_state RENAME TO theme_selection",
      "UPDATE background_media SET upgrade_probe = NULL",
      "INSERT OR IGNORE INTO theme_selection (id) VALUES (1)",
      "DROP INDEX IF EXISTS theme_state_preset",
      "DROP TRIGGER background_upload_cleanup",
    ];
    expect(migrationListErrors(appended, features)).toEqual([]);
  });

  it("rejects appended statements that touch an unprefixed object or are not migrations", () => {
    for (const statement of [
      "ALTER TABLE media ADD COLUMN content_hash TEXT",
      "ALTER TABLE background_media RENAME TO media",
      "CREATE INDEX media_hash ON background_media (content_hash)",
      "CREATE INDEX background_hash ON media (content_hash)",
      "CREATE TABLE chat_state (id INTEGER PRIMARY KEY)",
      "SELECT 1",
      "PRAGMA user_version = 7",
      "",
    ]) {
      expect(migrationListErrors([...BASELINE_MIGRATIONS, statement], features), statement).toContainEqual(
        expect.stringContaining("migration 6"),
      );
    }
  });
});

describe("populated upgrade harness", () => {
  it("seeds migrations 0–5 with media bytes, an active id, settings and an open upload", async () => {
    const host = await seeded();
    expect(appliedIds(host)).toEqual([0, 1, 2, 3, 4, 5]);
    await expectSeedIntact(host);
  });

  it("loads the shipped plugin over the seeded database without losing data", async () => {
    const host = await upgraded(await seeded());
    expect(appliedIds(host)).toEqual(MIGRATIONS.map((_, index) => index));
    await expectSeedIntact(host);
  });

  it("upgrades twice with appended migrations, including ALTER TABLE, and keeps every row", async () => {
    const first = await upgraded(await seeded(), [...MIGRATIONS, ADD_COLUMN]);
    const added = MIGRATIONS.length;
    expect(appliedIds(first)).toEqual([...MIGRATIONS.map((_, index) => index), added]);
    expect(columns(first, "background_media")).toContain("upgrade_probe");
    await expectSeedIntact(first);

    const second = await upgraded(first, [...MIGRATIONS, ADD_COLUMN, ADD_INDEX]);
    expect(appliedIds(second)).toEqual([...MIGRATIONS.map((_, index) => index), added, added + 1]);
    await expectSeedIntact(second);

    // A reload with nothing new is a no-op.
    const before = appliedIds(second);
    const third = await upgraded(second, [...MIGRATIONS, ADD_COLUMN, ADD_INDEX]);
    expect(appliedIds(third)).toEqual(before);
    await expectSeedIntact(third);
  });

  it("refuses to load when a recorded statement no longer matches", async () => {
    const host = await seeded();
    const edited = [...BASELINE_MIGRATIONS];
    edited[1] = edited[1]!.replace("active_id TEXT", "active_id TEXT, extra TEXT");
    await expect(upgradeHost(host, edited)).rejects.toThrow(/migration 1 does not match/);
    await expectSeedIntact(host);
  });

  it("exposes the seed so later migrations can assert against it", () => {
    expect(BASELINE_SEED.media.map((entry) => entry.id)).toContain(BASELINE_SEED.activeId);
    expect(BASELINE_SEED.media.some((entry) => entry.bytes.length >= 2048)).toBe(true);
  });
});
