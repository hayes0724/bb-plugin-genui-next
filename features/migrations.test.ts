import { readdirSync, readFileSync } from "node:fs";
import { afterEach, describe, expect, it } from "vitest";
import { DESTRUCTIVE_MIGRATIONS, MIGRATIONS } from "./migrations";
import {
  BASELINE_MIGRATIONS,
  BASELINE_SEED,
  expectSeedIntact,
  expectSeedRows,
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

async function upgraded(host: UpgradeHost, migrations?: readonly string[], options?: { verify?: boolean }) {
  const next = await upgradeHost(host, migrations, options);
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
    expect(migrationListErrors(MIGRATIONS, featureDirs, DESTRUCTIVE_MIGRATIONS)).toEqual([]);
  });

  it("names a reviewed reason and an existing preservation test for every destructive migration", () => {
    const testSources = readdirSync(new URL("./", import.meta.url), { recursive: true, withFileTypes: true })
      .filter((entry) => entry.isFile() && /\.test\.tsx?$/.test(entry.name))
      .map((entry) => readFileSync(`${entry.parentPath}/${entry.name}`, "utf8"))
      .join("\n");
    for (const [index, allowance] of Object.entries(DESTRUCTIVE_MIGRATIONS)) {
      expect(Number(index), `allowance ${index}`).toBeGreaterThanOrEqual(BASELINE_MIGRATIONS.length);
      expect(Number(index), `allowance ${index}`).toBeLessThan(MIGRATIONS.length);
      expect(allowance.reason.trim().length, `reason for ${index}`).toBeGreaterThan(0);
      expect(testSources, `preservation test for ${index}`).toContain(`it(${JSON.stringify(allowance.preservationTest)}`);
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

describe("append-only guard: every statement in an entry", () => {
  const features = ["background", "theme", "fonts"];
  const errorsFor = (statement: string, allowances = {}) =>
    migrationListErrors([...BASELINE_MIGRATIONS, statement], features, allowances);

  it("accepts the planned forms: snapshot table and backfill, media hash column and index, font storage", () => {
    expect(
      migrationListErrors(
        [
          ...BASELINE_MIGRATIONS,
          "CREATE TABLE theme_snapshot (id INTEGER PRIMARY KEY, settings TEXT NOT NULL, created_at INTEGER NOT NULL)",
          "INSERT INTO theme_snapshot (id, settings, created_at) SELECT 1, settings, 0 FROM background_state WHERE id = 1",
          "ALTER TABLE background_media ADD COLUMN content_hash TEXT",
          "UPDATE background_media SET content_hash = lower(hex(substr(bytes, 1, 16))) WHERE content_hash IS NULL",
          "CREATE UNIQUE INDEX background_media_hash ON background_media (content_hash) WHERE content_hash IS NOT NULL",
          `CREATE TABLE fonts_face (
            id TEXT PRIMARY KEY,
            family TEXT NOT NULL,
            bytes BLOB NOT NULL REFERENCES fonts_face_source (id)
          )`,
          `CREATE TRIGGER fonts_face_touch AFTER UPDATE OF family ON fonts_face
           BEGIN UPDATE fonts_face SET family = trim(NEW.family) WHERE id = NEW.id AND family <> trim(NEW.family); END`,
        ],
        features,
      ),
    ).toEqual([]);
  });

  it("rejects an unprefixed statement after a prefixed one in the same entry", () => {
    expect(errorsFor("UPDATE background_media SET name = name; CREATE TABLE evil (x)")).toContainEqual(
      expect.stringContaining("evil"),
    );
    expect(errorsFor("UPDATE background_media SET name = name /* note */; DROP TABLE evil")).toContainEqual(
      expect.stringContaining("migration 6"),
    );
  });

  it("is not fooled by semicolons or SQL inside strings and comments", () => {
    expect(errorsFor("UPDATE background_media SET name = 'a; CREATE TABLE evil (x)' WHERE id = ''")).toEqual([]);
    expect(errorsFor("-- CREATE TABLE evil (x);\nUPDATE background_media SET name = name")).toEqual([]);
  });

  it("checks trigger bodies", () => {
    expect(
      errorsFor(`CREATE TRIGGER background_media_audit AFTER DELETE ON background_media
        BEGIN DELETE FROM audit_log WHERE id = OLD.id; END`),
    ).toContainEqual(expect.stringContaining("audit_log"));
    expect(
      errorsFor(`CREATE TRIGGER background_media_audit AFTER DELETE ON background_media
        BEGIN SELECT CASE WHEN OLD.size > 0 THEN 1 END; ATTACH DATABASE 'x' AS y; END`),
    ).toContainEqual(expect.stringContaining("migration 6"));
  });

  it("checks tables read through FROM, JOIN and REFERENCES", () => {
    expect(errorsFor("INSERT INTO background_state (id, settings) SELECT 2, value FROM other_settings")).toContainEqual(
      expect.stringContaining("other_settings"),
    );
    expect(
      errorsFor("UPDATE background_media SET name = (SELECT m.name FROM background_media m, legacy_names l WHERE l.id = m.id)"),
    ).toContainEqual(expect.stringContaining("legacy_names"));
    expect(errorsFor("CREATE TABLE background_x (id TEXT REFERENCES media (id))")).toContainEqual(
      expect.stringContaining('"media"'),
    );
  });

  it("rejects statements outside the supported forms", () => {
    for (const statement of [
      "ATTACH DATABASE 'other.db' AS other",
      "PRAGMA writable_schema = 1",
      "CREATE VIEW background_view AS SELECT 1",
      "CREATE TEMP TABLE background_tmp (x)",
      "BEGIN; UPDATE background_media SET name = name; COMMIT",
      "VACUUM",
    ]) {
      expect(errorsFor(statement), statement).toContainEqual(expect.stringContaining("migration 6"));
    }
  });

  it("rejects an entry that does not run on the populated schema", () => {
    expect(errorsFor("ALTER TABLE background_media ADD COLUMN size INTEGER")).toContainEqual(
      expect.stringContaining("does not run"),
    );
  });

  it("requires a reviewed allowance for appends that drop, delete or overwrite data", () => {
    for (const statement of [
      "DROP TABLE background_upload",
      "DROP TABLE IF EXISTS background_upload_chunk",
      "DELETE FROM background_upload_chunk",
      "DELETE FROM background_media WHERE 1",
      "ALTER TABLE background_media DROP COLUMN source_url",
      "UPDATE background_media SET bytes = zeroblob(0)",
      "UPDATE background_state SET settings = '{}'",
    ]) {
      expect(errorsFor(statement), statement).toContainEqual(expect.stringContaining("needs a reviewed allowance"));
      expect(
        errorsFor(statement, { 6: { reason: "reviewed", preservationTest: "keeps what matters" } }),
        statement,
      ).toEqual([]);
    }
    // A trigger body is held to the same rule: it runs later, on ordinary writes.
    for (const statement of [
      `CREATE TRIGGER background_state_wipe AFTER UPDATE ON background_state
        BEGIN DELETE FROM background_media; END`,
      `CREATE TRIGGER background_state_prune AFTER UPDATE ON background_state
        BEGIN DELETE FROM background_media WHERE id <> NEW.active_id; END`,
      `CREATE TRIGGER background_media_scrub AFTER INSERT ON background_media
        BEGIN UPDATE background_state SET settings = '{}' WHERE id = 1; END`,
      `CREATE TRIGGER background_media_blank AFTER UPDATE ON background_media
        BEGIN UPDATE background_media SET bytes = zeroblob(0); END`,
      `CREATE TRIGGER background_media_clobber AFTER INSERT ON background_media
        BEGIN INSERT OR REPLACE INTO background_state (id, settings) VALUES (1, '{}'); END`,
      `CREATE TRIGGER background_media_either AFTER DELETE ON background_media
        BEGIN DELETE FROM background_upload_chunk WHERE upload_id = OLD.id OR 1; END`,
    ]) {
      expect(errorsFor(statement), statement).toContainEqual(expect.stringContaining("needs a reviewed allowance"));
      expect(
        errorsFor(statement, { 6: { reason: "reviewed", preservationTest: "keeps what matters" } }),
        statement,
      ).toEqual([]);
    }
    // Row-scoped bodies are not destructive: a cascade on delete, a write to the
    // row being written, and inserts.
    for (const statement of [
      `CREATE TRIGGER background_media_cascade AFTER DELETE ON background_media
        BEGIN DELETE FROM background_upload_chunk WHERE upload_id = OLD.id; END`,
      `CREATE TRIGGER background_media_trim AFTER UPDATE OF name ON background_media
        BEGIN UPDATE background_media SET name = trim(NEW.name) WHERE id = NEW.id AND name <> trim(NEW.name); END`,
      `CREATE TRIGGER background_media_note AFTER INSERT ON background_media
        BEGIN INSERT OR IGNORE INTO background_upload_chunk (upload_id, chunk_index, bytes) VALUES (NEW.id, 0, x''); SELECT 1; END`,
    ]) {
      expect(errorsFor(statement), statement).toEqual([]);
    }
    // A targeted delete that removes nothing in the populated fixture is fine,
    // and so is a rename or a backfill of a new column.
    expect(errorsFor("DELETE FROM background_upload_chunk WHERE upload_id = 'gone'")).toEqual([]);
    expect(errorsFor("ALTER TABLE background_media RENAME COLUMN source_url TO origin_url")).toEqual([]);
    expect(
      migrationListErrors(
        [...BASELINE_MIGRATIONS, "ALTER TABLE background_media ADD COLUMN content_hash TEXT", "UPDATE background_media SET content_hash = hex(id)"],
        features,
      ),
    ).toEqual([]);
  });
});

describe("append-only guard: rows compared by primary key", () => {
  const features = ["background", "fonts"];
  const allowance = { reason: "reviewed", preservationTest: "keeps what matters" };
  const ASSET_TABLE = "CREATE TABLE fonts_asset (id TEXT PRIMARY KEY, bytes BLOB NOT NULL) WITHOUT ROWID";
  const ASSET_ROW = "INSERT INTO fonts_asset (id, bytes) VALUES ('face', x'00010203')";

  it("catches an overwrite in a WITHOUT ROWID table filled by an earlier append", () => {
    const list = [...BASELINE_MIGRATIONS, ASSET_TABLE, ASSET_ROW, "UPDATE fonts_asset SET bytes = x'ff'"];
    expect(migrationListErrors(list, features)).toEqual([
      expect.stringMatching(/^migration 8 .*fonts_asset.*needs a reviewed allowance/),
    ]);
    expect(migrationListErrors(list, features, { 8: allowance })).toEqual([]);
  });

  it("catches a WITHOUT ROWID row moved to another key", () => {
    const list = [...BASELINE_MIGRATIONS, ASSET_TABLE, ASSET_ROW, "UPDATE fonts_asset SET id = 'renamed'"];
    expect(migrationListErrors(list, features)).toContainEqual(expect.stringMatching(/^migration 8 .*fonts_asset/));
  });

  it("catches a rowid table whose rows move to other keys", () => {
    expect(
      migrationListErrors([...BASELINE_MIGRATIONS, "UPDATE background_media SET id = 'x' || id"], features),
    ).toContainEqual(expect.stringMatching(/^migration 6 .*background_media/));
  });

  it("accepts a backfill of a new column in a WITHOUT ROWID table", () => {
    expect(
      migrationListErrors(
        [...BASELINE_MIGRATIONS, ASSET_TABLE, ASSET_ROW, "ALTER TABLE fonts_asset ADD COLUMN family TEXT", "UPDATE fonts_asset SET family = 'Sample'"],
        features,
      ),
    ).toEqual([]);
  });
});

describe("populated upgrade harness", () => {
  it("seeds migrations 0–5 with media bytes, an active id, settings and an open upload", async () => {
    const host = await seeded();
    expect(appliedIds(host)).toEqual([0, 1, 2, 3, 4, 5]);
    expectSeedRows(host);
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
    expectSeedRows(host);
  });

  it("requires the plugin loaded for the RPC and ranged-read checks", async () => {
    await expect(expectSeedIntact(await seeded())).rejects.toThrow(/plugin is not loaded/);
  });

  it("catches a dropped upload table that leaves media and settings intact", async () => {
    const host = await upgraded(await seeded(), [...MIGRATIONS, "DROP TABLE background_upload"], { verify: false });
    await expect(expectSeedIntact(host)).rejects.toThrow(/background_upload/);
  });

  it("fires appended triggers through ordinary writes and catches one that wipes media", async () => {
    const wipe = `CREATE TRIGGER background_state_wipe AFTER UPDATE ON background_state
      BEGIN DELETE FROM background_media; END`;
    // The guard refuses it without an allowance …
    expect(migrationListErrors([...MIGRATIONS, wipe], featureDirs)).toContainEqual(
      expect.stringContaining("needs a reviewed allowance"),
    );
    // … and even with one, the upgrade check saves settings over RPC and sees the media go.
    await expect(upgradeHost(await seeded(), [...MIGRATIONS, wipe])).rejects.toThrow(/media/);

    // An insert trigger on the upload table fires on the tour's upload.
    const chunks = `CREATE TRIGGER background_upload_reset AFTER INSERT ON background_upload
      BEGIN DELETE FROM background_upload_chunk; END`;
    expect(migrationListErrors([...MIGRATIONS, chunks], featureDirs)).toContainEqual(
      expect.stringContaining("needs a reviewed allowance"),
    );
    await expect(upgradeHost(await seeded(), [...MIGRATIONS, chunks])).rejects.toThrow(/chunk/);
  });

  it("keeps the seed through the write tour on the shipped list", async () => {
    const host = await upgraded(await seeded());
    await expectSeedIntact(host);
    await expectSeedIntact(host); // the tour leaves the seed as it found it
  });

  it("verifies the seed on every upgrade unless told not to", async () => {
    await expect(upgradeHost(await seeded(), [...MIGRATIONS, "DELETE FROM background_upload_chunk"])).rejects.toThrow();
  });

  it("exposes the seed so later migrations can assert against it", () => {
    expect(BASELINE_SEED.media.map((entry) => entry.id)).toContain(BASELINE_SEED.activeId);
    expect(BASELINE_SEED.media.some((entry) => entry.bytes.length >= 2048)).toBe(true);
  });
});
