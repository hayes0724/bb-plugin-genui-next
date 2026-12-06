import { readdirSync, readFileSync } from "node:fs";
import { afterEach, describe, expect, it, vi } from "vitest";
import { DESTRUCTIVE_MIGRATIONS, MIGRATIONS, TRIGGER_MIGRATIONS } from "./migrations";
import Database from "better-sqlite3";
import { MAX_CHUNK_BYTES, type Snapshot } from "./background/model";
import type { AppearanceSnapshot } from "./appearance/model";
import { openAppearanceStore } from "./appearance/server";
import { assetIdentity } from "./contract/digest";
import { canonicalJson } from "./contract/digest";
import { expectContentInvariant } from "./background/content-invariant.fixture";
import { createStager } from "./background/stage";
import { fetchStub, lookupStub, mp4, ok, png } from "./background/test-helpers";
import {
  BASELINE_MIGRATIONS,
  BASELINE_SEED,
  expectSeedIntact,
  expectSeedRows,
  migrationListErrors,
  seedBaselineHost,
  storedMediaBytes,
  tableRows,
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
    expect(
      migrationListErrors(MIGRATIONS, featureDirs, { destructive: DESTRUCTIVE_MIGRATIONS, triggers: TRIGGER_MIGRATIONS }),
    ).toEqual([]);
  });

  it("names a reviewed reason and an existing preservation test for every destructive migration and trigger", () => {
    const testSources = readdirSync(new URL("./", import.meta.url), { recursive: true, withFileTypes: true })
      .filter((entry) => entry.isFile() && /\.test\.tsx?$/.test(entry.name))
      .map((entry) => readFileSync(`${entry.parentPath}/${entry.name}`, "utf8"))
      .join("\n");
    for (const [index, allowance] of [...Object.entries(DESTRUCTIVE_MIGRATIONS), ...Object.entries(TRIGGER_MIGRATIONS)]) {
      expect(Number(index), `allowance ${index}`).toBeGreaterThanOrEqual(BASELINE_MIGRATIONS.length);
      expect(Number(index), `allowance ${index}`).toBeLessThan(MIGRATIONS.length);
      expect(allowance.reason.trim().length, `reason for ${index}`).toBeGreaterThan(0);
      expect(testSources, `preservation test for ${index}`).toContain(`it(${JSON.stringify(allowance.preservationTest)}`);
    }
  });

  it("records every appended index: the index map in migrations.ts and the README match the list", () => {
    const source = readFileSync(new URL("./migrations.ts", import.meta.url), "utf8");
    const map = source.slice(source.indexOf("// Index map:"), source.indexOf("import "));
    const ranges = [...map.matchAll(/^\/\/\s+(\d+)(?:–(\d+))?\s+(\w+)/gm)].map((match) => ({
      from: Number(match[1]),
      to: Number(match[2] ?? match[1]),
      feature: match[3]!,
    }));
    // Contiguous from 0, one feature per range, every statement in its owner's namespace.
    let next = 0;
    for (const { from, to, feature } of ranges) {
      expect(from, `${feature} starts where the previous range ended`).toBe(next);
      expect(featureDirs, feature).toContain(feature);
      for (let index = from; index <= to; index += 1) {
        expect(MIGRATIONS[index], `migration ${index} belongs to ${feature}`).toContain(`${feature}_`);
      }
      next = to + 1;
    }
    expect(next, "the map covers every migration").toBe(MIGRATIONS.length);
    expect(map).toContain(`next free index: ${MIGRATIONS.length}`);

    // Each feature's section header in the list names the same range.
    const span = (from: number, to: number) => (from === to ? `${from}` : `${from}–${to}`);
    const headers = [...source.matchAll(/^\s*\/\/ ---- (\w+) \(([^)]*)\)/gm)].map((match) => [match[1], match[2]]);
    expect(headers, "section headers").toEqual(ranges.map(({ from, to, feature }) => [feature, span(from, to)]));

    const readme = readFileSync(new URL("../README.md", import.meta.url), "utf8").replace(/\s+/g, " ");
    for (const { from, to, feature } of ranges) {
      const words = from === to ? `index ${from}` : `indexes ${from}–${to}`;
      const recorded = new RegExp(`${feature}[^.]*\\b${words}\\b`).test(readme);
      expect(recorded, `README records ${feature} at ${words}`).toBe(true);
    }
    expect(readme.includes(`next free index is ${MIGRATIONS.length}`), `README: next free index is ${MIGRATIONS.length}`).toBe(true);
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
  const reviewed = { reason: "reviewed", preservationTest: "keeps what matters" };
  const errorsFor = (statement: string, entries: Parameters<typeof migrationListErrors>[2] = {}) =>
    migrationListErrors([...BASELINE_MIGRATIONS, statement], features, entries);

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
        { triggers: { 12: { reason: "trims family names", preservationTest: "keeps what matters" } } },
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
      expect(errorsFor(statement, { destructive: { 6: reviewed } }), statement).toEqual([]);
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

describe("append-only guard: triggers", () => {
  const features = ["background", "fonts"];
  const reviewed = { reason: "reviewed", preservationTest: "keeps what matters" };
  const errorsFor = (statement: string, entries: Parameters<typeof migrationListErrors>[2] = {}) =>
    migrationListErrors([...BASELINE_MIGRATIONS, statement], features, entries);

  // Whatever the body, a trigger runs later on ordinary writes, so every
  // appended one is reviewed: a WHERE on NEW or OLD does not prove it only
  // touches the row that fired it.
  const TRIGGERS = [
    `CREATE TRIGGER background_state_wipe AFTER UPDATE ON background_state
      BEGIN DELETE FROM background_media; END`,
    `CREATE TRIGGER background_media_upsert AFTER UPDATE OF name ON background_media WHEN NEW.name <> OLD.name
      BEGIN INSERT INTO background_state (id, settings) VALUES (1, '{}')
        ON CONFLICT (id) DO UPDATE SET settings = excluded.settings; END`,
    `CREATE TRIGGER background_media_by_name AFTER UPDATE OF name ON background_media
      BEGIN UPDATE background_media SET bytes = zeroblob(0)
        WHERE kind = NEW.name AND EXISTS (SELECT 1 FROM background_media WHERE id = NEW.id); END`,
    `CREATE TRIGGER background_media_by_kind AFTER UPDATE OF name ON background_media
      BEGIN UPDATE background_media SET bytes = zeroblob(0) WHERE kind = NEW.kind; END`,
    `CREATE TRIGGER background_media_cascade AFTER DELETE ON background_media
      BEGIN DELETE FROM background_upload_chunk WHERE upload_id = OLD.id; END`,
    `CREATE TRIGGER background_media_trim AFTER UPDATE OF name ON background_media
      BEGIN UPDATE background_media SET name = trim(NEW.name) WHERE id = NEW.id AND name <> trim(NEW.name); END`,
    `CREATE TRIGGER background_media_note AFTER INSERT ON background_media
      BEGIN SELECT 1; END`,
  ];

  it("requires a reviewed trigger entry for every appended trigger, whatever its body", () => {
    for (const statement of TRIGGERS) {
      expect(errorsFor(statement), statement).toEqual([expect.stringMatching(/^migration 6 creates trigger .*TRIGGER_MIGRATIONS/)]);
      expect(errorsFor(statement, { destructive: { 6: reviewed } }), statement).toContainEqual(
        expect.stringContaining("TRIGGER_MIGRATIONS"),
      );
      expect(errorsFor(statement, { triggers: { 6: reviewed } }), statement).toEqual([]);
    }
  });

  it("still checks a reviewed trigger's names and body forms", () => {
    expect(
      errorsFor(
        `CREATE TRIGGER background_media_audit AFTER DELETE ON background_media
          BEGIN DELETE FROM audit_log WHERE id = OLD.id; END`,
        { triggers: { 6: reviewed } },
      ),
    ).toContainEqual(expect.stringContaining("audit_log"));
  });

  it("grandfathers the shipped cleanup trigger at index 5", () => {
    expect(migrationListErrors([...BASELINE_MIGRATIONS], features)).toEqual([]);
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
    expect(migrationListErrors(list, features, { destructive: { 8: allowance } })).toEqual([]);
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

  it("tells apart rows whose nullable key is NULL", () => {
    const list = [
      ...BASELINE_MIGRATIONS,
      "CREATE TABLE fonts_role (role TEXT PRIMARY KEY, face TEXT)",
      "INSERT INTO fonts_role (role, face) VALUES (NULL, 'a'), (NULL, 'b')",
      "UPDATE fonts_role SET face = 'z' WHERE face = 'a'",
    ];
    expect(migrationListErrors(list, features)).toContainEqual(expect.stringMatching(/^migration 8 .*fonts_role/));
  });

  it("reads integers beyond 2^53 exactly, in keys and in values", () => {
    const keys = [
      ...BASELINE_MIGRATIONS,
      "CREATE TABLE fonts_big (n INTEGER PRIMARY KEY, v TEXT)",
      "INSERT INTO fonts_big (n, v) VALUES (9007199254740992, 'a'), (9007199254740993, 'b')",
      "UPDATE fonts_big SET v = 'z' WHERE n = 9007199254740992",
    ];
    expect(migrationListErrors(keys, features)).toContainEqual(expect.stringMatching(/^migration 8 .*fonts_big/));
    const values = [
      ...BASELINE_MIGRATIONS,
      "CREATE TABLE fonts_count (id TEXT PRIMARY KEY NOT NULL, n INTEGER)",
      "INSERT INTO fonts_count (id, n) VALUES ('a', 9007199254740993)",
      "UPDATE fonts_count SET n = 9007199254740992",
    ];
    expect(migrationListErrors(values, features)).toContainEqual(expect.stringMatching(/^migration 8 .*fonts_count/));
  });

  it("does not confuse an integer with the same text or real", () => {
    const list = [
      ...BASELINE_MIGRATIONS,
      "CREATE TABLE fonts_mixed (id TEXT PRIMARY KEY NOT NULL, v)",
      "INSERT INTO fonts_mixed (id, v) VALUES ('a', 1)",
      "UPDATE fonts_mixed SET v = '1'",
    ];
    expect(migrationListErrors(list, features)).toContainEqual(expect.stringMatching(/^migration 8 .*fonts_mixed/));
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

describe("append-only guard: row identity", () => {
  const features = ["background", "fonts"];

  it("rejects a table column named after a row identity", () => {
    for (const name of ["rowid", "_rowid_", "OID", "__rowid"]) {
      for (const entries of [
        [`CREATE TABLE fonts_probe (id INTEGER PRIMARY KEY, ${name} TEXT)`],
        ["CREATE TABLE fonts_probe (id INTEGER PRIMARY KEY, v TEXT)", `ALTER TABLE fonts_probe ADD COLUMN ${name} TEXT`],
        ["CREATE TABLE fonts_probe (id INTEGER PRIMARY KEY, v TEXT)", `ALTER TABLE fonts_probe RENAME COLUMN v TO ${name}`],
        [`CREATE TABLE fonts_probe (${name} TEXT PRIMARY KEY NOT NULL) WITHOUT ROWID`],
      ]) {
        expect(migrationListErrors([...BASELINE_MIGRATIONS, ...entries], features), entries.join("; ")).toContainEqual(
          expect.stringMatching(new RegExp(`^migration ${5 + entries.length} gives fonts_probe a column named ${name}, `)),
        );
      }
    }
  });

  it("rejects INTEGER PRIMARY KEY DESC, which is not a rowid alias, but accepts PRIMARY KEY (id DESC)", () => {
    expect(
      migrationListErrors([...BASELINE_MIGRATIONS, "CREATE TABLE fonts_desc (id INTEGER PRIMARY KEY DESC, v TEXT)"], features),
    ).toEqual([expect.stringMatching(/^migration 6 declares fonts_desc\.id INTEGER PRIMARY KEY DESC/)]);
    expect(
      migrationListErrors([...BASELINE_MIGRATIONS, "CREATE TABLE fonts_desc (id INTEGER, v TEXT, PRIMARY KEY (id DESC))"], features),
    ).toEqual([]);
  });

  describe("tableRows", () => {
    const dbs: Database.Database[] = [];
    afterEach(() => dbs.splice(0).forEach((db) => db.close()));
    function db(...statements: string[]) {
      const opened = new Database(":memory:");
      dbs.push(opened);
      for (const statement of statements) opened.exec(statement);
      return opened;
    }

    it("reads every column as a value, whatever it is named, apart from the identity", () => {
      const probe = db("CREATE TABLE t (id INTEGER PRIMARY KEY, __rowid TEXT)", "INSERT INTO t VALUES (1, 'saved')");
      expect([...tableRows(probe, "t").values()]).toEqual([{ id: 1n, __rowid: "saved" }]);
      const keyed = db("CREATE TABLE t (__rowid TEXT PRIMARY KEY NOT NULL, v TEXT)", "INSERT INTO t VALUES ('a', 'x'), ('b', 'y')");
      expect(tableRows(keyed, "t").size).toBe(2);
    });

    it("uses an unshadowed rowid name when a column takes rowid", () => {
      const shadowed = db(
        "CREATE TABLE t (role TEXT PRIMARY KEY, rowid TEXT)",
        "INSERT INTO t (role, rowid) VALUES (NULL, 'same'), (NULL, 'same')",
      );
      expect(tableRows(shadowed, "t").size).toBe(2);
    });

    it("tells apart duplicate NULL keys under INTEGER PRIMARY KEY DESC", () => {
      const desc = db("CREATE TABLE t (id INTEGER PRIMARY KEY DESC, v TEXT)", "INSERT INTO t VALUES (NULL, 'a'), (NULL, 'b')");
      expect([...tableRows(desc, "t").values()].map((row) => row.v)).toEqual(["a", "b"]);
    });

    it("fails loudly when a table has no unambiguous row identity", () => {
      const ambiguous = db("CREATE TABLE t (rowid TEXT, _rowid_ TEXT, oid TEXT)", "INSERT INTO t VALUES ('a', 'b', 'c')");
      expect(() => tableRows(ambiguous, "t")).toThrow(/no unambiguous row identity/);
    });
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

  it("fires appended triggers through ordinary writes, including a real rename, and catches data loss", async () => {
    const reviewedTrigger = { triggers: { [MIGRATIONS.length]: { reason: "reviewed", preservationTest: "keeps what matters" } } };
    for (const [trigger, lost] of [
      // Wipes the library when the state is saved.
      [`CREATE TRIGGER background_state_wipe AFTER UPDATE ON background_state
        BEGIN DELETE FROM background_media; END`, /media/],
      // Wipes every chunk when an upload starts.
      [`CREATE TRIGGER background_upload_reset AFTER INSERT ON background_upload
        BEGIN DELETE FROM background_upload_chunk; END`, /chunk/],
      // Erases the saved settings when an entry's name actually changes.
      // background_state is only a copy, rewritten from the active revision on
      // every commit, so the loss has to hit the revision to stick.
      [`CREATE TRIGGER background_media_upsert AFTER UPDATE OF name ON background_media WHEN NEW.name <> OLD.name
        BEGIN UPDATE appearance_revision SET base = json_remove(base, '$."background.opacity"')
          WHERE id = (SELECT revision_id FROM appearance_head); END`, /settings/],
      // Zeroes every entry of the renamed entry's kind.
      [`CREATE TRIGGER background_media_by_kind AFTER UPDATE OF name ON background_media
        BEGIN UPDATE background_media SET bytes = zeroblob(0) WHERE kind = NEW.kind; END`, /bytes/],
      // Clears the source URL while an entry has another name, and puts it back
      // on the rename back, so only a check between the two renames sees it.
      [`CREATE TABLE background_url_stash (id TEXT PRIMARY KEY NOT NULL, url TEXT);
        CREATE TRIGGER background_url_hide AFTER UPDATE OF name ON background_media WHEN NEW.name LIKE '%(renamed on tour)'
        BEGIN INSERT INTO background_url_stash (id, url) SELECT id, source_url FROM background_media WHERE id = NEW.id;
          UPDATE background_media SET source_url = NULL WHERE id = NEW.id; END;
        CREATE TRIGGER background_url_restore AFTER UPDATE OF name ON background_media WHEN NEW.name NOT LIKE '%(renamed on tour)'
        BEGIN UPDATE background_media SET source_url = (SELECT url FROM background_url_stash WHERE id = NEW.id)
            WHERE id = NEW.id AND EXISTS (SELECT 1 FROM background_url_stash WHERE id = NEW.id);
          DELETE FROM background_url_stash WHERE id = NEW.id; END`, /source_url/],
    ] as const) {
      // The guard admits each only with a reviewed trigger entry …
      expect(migrationListErrors([...MIGRATIONS, trigger], featureDirs)).toContainEqual(
        expect.stringContaining("TRIGGER_MIGRATIONS"),
      );
      expect(migrationListErrors([...MIGRATIONS, trigger], featureDirs, reviewedTrigger), trigger).toEqual([]);
      // … and the upgrade check's write tour still sees what it loses.
      await expect(upgradeHost(await seeded(), [...MIGRATIONS, trigger]), trigger).rejects.toThrow(lost);
    }
  });

  it("keeps the seed through the write tour on the shipped list", async () => {
    const host = await upgraded(await seeded());
    await expectSeedIntact(host);
    await expectSeedIntact(host); // the tour leaves the seed as it found it
  });

  it("verifies the seed on every upgrade unless told not to", async () => {
    await expect(upgradeHost(await seeded(), [...MIGRATIONS, "DELETE FROM background_upload_chunk"])).rejects.toThrow();
  });

  it("resumes and finishes the seeded upload after an upgrade", async () => {
    const host = await upgraded(await seeded());
    const upload = BASELINE_SEED.upload;
    expect(upload.chunks.every((chunk) => chunk.length === MAX_CHUNK_BYTES)).toBe(true);
    const { received } = (await host.harness.behavior.callRpc("background.appendChunk", {
      uploadId: upload.id,
      index: upload.chunks.length,
      base64: upload.rest.toString("base64"),
    })) as { received: number };
    expect(received).toBe(upload.expected);
    const snapshot = (await host.harness.behavior.callRpc("background.finishUpload", { uploadId: upload.id })) as Snapshot;
    const added = snapshot.library.find((entry) => entry.id === snapshot.activeId)!;
    expect(added).toMatchObject({ name: upload.name, mime: upload.mime, size: upload.expected, source: "upload" });
    const db = host.bb.storage.database();
    expect(storedMediaBytes(db, added.id)?.equals(Buffer.concat([...upload.chunks, upload.rest]))).toBe(true);
    expect(db.prepare("SELECT count(*) AS n FROM background_upload_chunk WHERE upload_id = ?").get(upload.id)).toEqual({ n: 0 });
  });

  it("exposes the seed so later migrations can assert against it", () => {
    expect(BASELINE_SEED.media.map((entry) => entry.id)).toContain(BASELINE_SEED.activeId);
    expect(BASELINE_SEED.media.some((entry) => entry.bytes.length >= 2048)).toBe(true);
  });
});

describe("appearance head on start", () => {
  const seed = BASELINE_SEED;
  const seededBase = {
    ...Object.fromEntries(Object.entries(seed.settings).map(([key, value]) => [`background.${key}`, value])),
    "background.media": seed.activeId,
  };
  const head = (host: UpgradeHost) =>
    host.bb.storage.database().prepare("SELECT * FROM appearance_head").all() as Array<Record<string, unknown>>;
  const revisions = (host: UpgradeHost) =>
    host.bb.storage.database().prepare("SELECT id, cause, base FROM appearance_revision ORDER BY id").all() as Array<{
      id: number;
      cause: string;
      base: string;
    }>;
  const legacySettings = (host: UpgradeHost) =>
    JSON.parse(
      (host.bb.storage.database().prepare("SELECT settings FROM background_state WHERE id = 1").get() as { settings: string })
        .settings,
    ) as Record<string, unknown>;

  it("seeds revision 1 from background_state on the first start, before any feature reads it", async () => {
    const host = await upgraded(await seeded(), undefined, { verify: false });
    expect(head(host)).toHaveLength(1);
    expect(revisions(host).map(({ id, cause }) => ({ id, cause }))).toEqual([{ id: 1, cause: "seed" }]);
    const view = openAppearanceStore(host.bb).read();
    expect(view).toMatchObject({ revision: 1, seq: 1, layers: { base: seededBase, edits: {} }, issues: [] });
    expect(view.values).toMatchObject(seededBase);
    // The copy is rewritten from the resolution: the retired key is gone.
    expect(legacySettings(host)).toEqual(seed.settings);
    await expectSeedIntact(host);
  });

  it("upgrades the populated 0–5 database twice and reloads, keeping one durable base", async () => {
    const db = (host: UpgradeHost) => host.bb.storage.database();
    const count = (host: UpgradeHost, table: string) =>
      (db(host).prepare(`SELECT count(*) AS n FROM ${table}`).get() as { n: number }).n;
    const rowsOnce = (host: UpgradeHost, label: string) => {
      expect(count(host, "appearance_head"), `${label}: one head`).toBe(1);
      expect(revisions(host).filter((row) => row.cause === "seed"), `${label}: seeded once`).toHaveLength(1);
      expect(count(host, "background_state"), `${label}: one state row`).toBe(1);
      expect(count(host, "background_media"), `${label}: no duplicated media`).toBe(seed.media.length);
      expect(appliedIds(host), `${label}: each migration recorded once`).toEqual(MIGRATIONS.map((_, index) => index));
    };
    /** Through the readers clients use: appearance.get and background.get answer from one revision. */
    const read = async (host: UpgradeHost) => {
      const view = (await host.harness.behavior.callRpc("appearance.get", null)) as AppearanceSnapshot;
      const snapshot = (await host.harness.behavior.callRpc("background.get", null)) as Snapshot;
      expect(snapshot.revision).toBe(view.revision);
      expect(snapshot.seq).toBe(view.seq);
      expect(snapshot.settings).toEqual(seed.settings);
      expect(snapshot.activeId).toBe(seed.activeId);
      expect(view.layers).toEqual({ base: seededBase, preset: null, edits: {} });
      expect(view.values).toMatchObject(seededBase);
      expect(view.sources).toMatchObject({ "background.opacity": "base", "background.media": "base" });
      return view;
    };

    // First upgrade: the seed becomes revision 1.
    const first = await upgraded(await seeded(), undefined, { verify: false });
    const seededView = await read(first);
    expect(seededView).toMatchObject({ revision: 1, seq: 1 });
    rowsOnce(first, "first upgrade");
    // Ordinary writes, the ranged read of the active clip, and the rows, twice.
    await expectSeedIntact(first);
    const written = await read(first);
    rowsOnce(first, "after the write tour");

    // Second upgrade over the same database: nothing seeds or imports again.
    const second = await upgraded(first, undefined, { verify: false });
    const again = await read(second);
    expect(again.revision, "the revision survives").toBe(written.revision);
    expect(again.seq, "nothing committed on start").toBe(written.seq);
    expect(again.epoch, "a fresh epoch").not.toBe(written.epoch);
    rowsOnce(second, "second upgrade");
    await expectSeedIntact(second);

    // A reload of the same build.
    const before = await read(second);
    const reloaded = await upgraded(second, undefined, { verify: false });
    const after = await read(reloaded);
    expect({ revision: after.revision, seq: after.seq }).toEqual({ revision: before.revision, seq: before.seq });
    rowsOnce(reloaded, "reload");
    await expectSeedIntact(reloaded);
  });

  it("records the built-in catalog as revision 1 on the upgrade, and every revision names it", async () => {
    const host = await upgraded(await seeded(), undefined, { verify: false });
    const db = host.bb.storage.database();
    expect(db.prepare("SELECT id FROM genui_catalog_revision").all()).toEqual([{ id: 1 }]);
    expect(db.prepare("SELECT id, catalog_rev FROM appearance_revision").all()).toEqual([{ id: 1, catalog_rev: 1 }]);
    expect(((await host.harness.behavior.callRpc("appearance.get", null)) as AppearanceSnapshot).catalogRev).toBe(1);
    const again = await upgraded(host, undefined, { verify: false });
    expect(again.bb.storage.database().prepare("SELECT count(*) AS n FROM genui_catalog_revision").get()).toEqual({ n: 1 });
    await expectSeedIntact(again);
  });

  it("writes a fresh epoch on every start and seeds once", async () => {
    const first = await upgraded(await seeded(), undefined, { verify: false });
    const epoch = head(first)[0]!.epoch;
    const second = await upgraded(first, undefined, { verify: false });
    expect(head(second)).toHaveLength(1);
    expect(head(second)[0]!.epoch).not.toBe(epoch);
    expect(revisions(second)[0]).toMatchObject({ id: 1, cause: "seed" });
    expect(JSON.parse(revisions(second)[0]!.base)).toEqual(seededBase);
  });

  it("imports once what an older build wrote to background_state while downgraded", async () => {
    const host = await upgraded(await seeded(), undefined, { verify: false });
    const before = openAppearanceStore(host.bb).read();
    // An older build ignores the appearance tables and saves its full settings.
    host.bb.storage
      .database()
      .prepare("UPDATE background_state SET settings = ?, active_id = ? WHERE id = 1")
      .run(JSON.stringify({ ...seed.settings, opacity: 0.45 }), seed.media[1]!.id);

    const back = await upgraded(host, undefined, { verify: false });
    const view = openAppearanceStore(back.bb).read();
    expect(view.revision).toBe(before.revision + 1);
    expect(revisions(back).at(-1)!.cause).toBe("import");
    expect(view.layers.base).toEqual({ ...seededBase, "background.opacity": 0.45, "background.media": seed.media[1]!.id });

    const again = await upgraded(back, undefined, { verify: false });
    expect(openAppearanceStore(again.bb).read().revision).toBe(view.revision);
  });
});

describe("media content hashes (10–13)", () => {
  const seed = BASELINE_SEED;
  const db = (host: UpgradeHost) => host.bb.storage.database();
  const hashes = (host: UpgradeHost) =>
    Object.fromEntries(
      (db(host).prepare("SELECT id, content_hash FROM background_media").all() as Array<{ id: string; content_hash: string | null }>).map(
        (row) => [row.id, row.content_hash],
      ),
    );
  /** The hasher runs after registration; wait until it has filled every row. */
  const hashed = (host: UpgradeHost) =>
    vi.waitFor(() => expect(Object.values(hashes(host))).not.toContain(null), { timeout: 10_000 });

  it("adds the hash and origin columns, the content index and the stage table", async () => {
    const host = await upgraded(await seeded(), undefined, { verify: false });
    expect(columns(host, "background_media")).toEqual(expect.arrayContaining(["content_hash", "origin"]));
    const indexes = db(host).prepare("PRAGMA index_list(background_media)").all() as Array<{ name: string; unique: number }>;
    expect(indexes).toContainEqual(expect.objectContaining({ name: "background_media_content", unique: 0 }));
    expect(columns(host, "background_stage")).toEqual([
      "source_key",
      "asset",
      "content_hash",
      "mime",
      "media_kind",
      "size",
      "bytes",
      "generation",
      "staged_at",
      "held",
    ]);
  });

  it("upgrades a populated library: ids, bytes and the selection are kept, and every row gets its content hash", async () => {
    const host = await upgraded(await seeded(), undefined, { verify: false });
    await hashed(host);
    expect(hashes(host)).toEqual(Object.fromEntries(seed.media.map((entry) => [entry.id, assetIdentity(entry.bytes)])));
    // Rows, bytes, the active selection, the ranged read and the write tour.
    await expectSeedIntact(host);
    const origins = db(host).prepare("SELECT origin FROM background_media").pluck().all();
    expect(origins).toEqual(seed.media.map(() => null));
  });

  it("hashes a row an older build inserted without one, after the next start", async () => {
    const host = await upgraded(await seeded(), undefined, { verify: false });
    await hashed(host);
    // An older build names its columns, so it leaves the hash NULL.
    const bytes = png(1234);
    db(host)
      .prepare(
        `INSERT INTO background_media (id, name, kind, mime, size, bytes, source, source_url, created_at)
         VALUES ('abcdefabcdefabcdefabcdef', 'later', 'image', 'image/png', ?, ?, 'upload', NULL, 1)`,
      )
      .run(bytes.length, bytes);
    const back = await upgraded(host, undefined, { verify: false });
    await hashed(back);
    expect(hashes(back)["abcdefabcdefabcdefabcdef"]).toBe(assetIdentity(bytes));
    await back.harness.behavior.callRpc("background.remove", { id: "abcdefabcdefabcdefabcdef" });
    await expectSeedIntact(back);
  });
});

describe("font storage (18–21)", () => {
  const db = (host: UpgradeHost) => host.bb.storage.database();

  it("adds the font file, face and stage tables and the face identity index", async () => {
    const host = await upgraded(await seeded());
    expect(columns(host, "fonts_file")).toEqual(["content_hash", "format", "size", "bytes", "created_at"]);
    expect(columns(host, "fonts_face")).toEqual([
      "id",
      "family",
      "weight",
      "style",
      "content_hash",
      "source",
      "source_url",
      "origin",
      "created_at",
    ]);
    expect(columns(host, "fonts_stage")).toEqual(["source_key", "content_hash", "format", "size", "held", "generation", "staged_at"]);
    const index = db(host).prepare("PRAGMA index_info(fonts_face_identity)").all() as Array<{ name: string }>;
    expect(index.map((column) => column.name)).toEqual(["family", "weight", "style", "content_hash"]);
    expect(
      (db(host).prepare("PRAGMA index_list(fonts_face)").all() as Array<{ name: string; unique: number }>).find(
        (entry) => entry.name === "fonts_face_identity",
      )?.unique,
    ).toBe(1);
  });

  it("upgrades a populated database twice with the font tables and keeps settings, the active id and ranged media bytes", async () => {
    // upgraded() runs expectSeedIntact on each host: rows, appearance.get,
    // background.get and a ranged read of the active clip, before and after a write tour.
    const once = await upgraded(await seeded());
    expect(appliedIds(once)).toEqual(MIGRATIONS.map((_, index) => index));
    const twice = await upgraded(once);
    expect(appliedIds(twice)).toEqual(MIGRATIONS.map((_, index) => index));
    for (const table of ["fonts_file", "fonts_face", "fonts_stage"]) {
      expect(db(twice).prepare(`SELECT count(*) FROM ${table}`).pluck().get(), table).toBe(0);
    }
  });
});

describe("media in pieces (14–17)", () => {
  const seed = BASELINE_SEED;
  const db = (host: UpgradeHost) => host.bb.storage.database();
  const layouts = (host: UpgradeHost) =>
    db(host).prepare("SELECT id, chunked, length(bytes) AS stored FROM background_media ORDER BY id").all() as Array<{
      id: string;
      chunked: number | null;
      stored: number;
    }>;
  /** The hasher converts after registration; wait until every row is in pieces. */
  const converted = (host: UpgradeHost) =>
    vi.waitFor(() => expect(layouts(host).every((row) => row.chunked === 1)).toBe(true), { timeout: 10_000 });

  it("adds the piece table, the chunked flag and the stage hold", async () => {
    const host = await upgraded(await seeded(), undefined, { verify: false });
    expect(columns(host, "background_chunk")).toEqual(["content_hash", "chunk_index", "bytes"]);
    expect(columns(host, "background_media")).toContain("chunked");
    expect(columns(host, "background_stage")).toContain("held");
  });

  it("converts the populated library to pieces and serves every seeded row's bytes before, after and across a restart", async () => {
    const before = await seeded();
    // Before: the 0–5 layout, bytes in each row's own column.
    expectSeedRows(before);
    const host = await upgraded(before, undefined, { verify: false });
    await converted(host);
    expect(layouts(host).map((row) => row.stored)).toEqual(seed.media.map(() => 0));
    for (const media of seed.media) expect(storedMediaBytes(db(host), media.id)?.equals(media.bytes), media.id).toBe(true);
    expectContentInvariant(db(host));
    await expectSeedIntact(host);
    const pieces = db(host).prepare("SELECT content_hash, chunk_index FROM background_chunk ORDER BY content_hash, chunk_index").all();

    const back = await upgraded(host);
    expect(layouts(back).every((row) => row.chunked === 1)).toBe(true);
    expect(db(back).prepare("SELECT content_hash, chunk_index FROM background_chunk ORDER BY content_hash, chunk_index").all()).toEqual(pieces);
    for (const media of seed.media) expect(storedMediaBytes(db(back), media.id)?.equals(media.bytes), media.id).toBe(true);
  });

  it("migration 17 keeps every stage row's key, content and generation, and the library", async () => {
    const host = await seeded();
    // Through 16, as the previous build left it: one stage row with its bytes, one memo.
    host.bb.storage.migrate(db(host), MIGRATIONS.slice(0, 17));
    const fetched = mp4(2600);
    const memoContent = seed.media[0]!.bytes;
    const URL_HELD = "https://cdn.example.com/held.mp4";
    const URL_MEMO = "https://cdn.example.com/memo.mp4";
    const key = (href: string) => canonicalJson(["acme-theme", "1.0.0", "clip", "url", href]);
    const insert = db(host).prepare(
      `INSERT INTO background_stage (source_key, asset, content_hash, mime, media_kind, size, bytes, generation, staged_at)
       VALUES (?, 'clip', ?, 'video/mp4', 'video', ?, ?, 4, ?)`,
    );
    insert.run(key(URL_HELD), assetIdentity(fetched), fetched.length, fetched, 1);
    insert.run(key(URL_MEMO), assetIdentity(memoContent), memoContent.length, null, 2);
    const stageBefore = tableRows(db(host), "background_stage");

    const after = await upgraded(host);
    const stageAfter = tableRows(db(after), "background_stage");
    expect([...stageAfter.keys()]).toEqual([...stageBefore.keys()]);
    for (const [rowKey, row] of stageBefore) {
      const { bytes: _bytes, ...kept } = row;
      expect(stageAfter.get(rowKey), rowKey).toEqual({ ...kept, bytes: null });
    }
    await vi.waitFor(() => expect(db(after).prepare("SELECT count(*) FROM background_media WHERE content_hash IS NULL").pluck().get()).toBe(0));

    // The held row's bytes are gone, so its key reads the source again; the
    // memo's content is in the library, so its key answers without reading.
    const fetch = fetchStub({ [URL_HELD]: () => ok(fetched), [URL_MEMO]: () => ok(memoContent) });
    const store = openAppearanceStore(after.bb);
    const stager = createStager({
      db: db(after),
      store,
      hasher: { hashesFor: async () => {} },
      download: { fetch, lookup: lookupStub(), timeoutMs: 2000 },
    });
    const generation = store.claim("acme:theme").generation;
    const supplier = { pluginId: "acme-theme", version: "1.0.0", rootDir: "/nonexistent" };
    const signal = new AbortController().signal;
    expect(await stager.stageClip({ generation, supplier, clip: { name: "Held", url: URL_HELD }, signal })).toMatchObject({ ok: true, via: "fetched" });
    expect(await stager.stageClip({ generation, supplier, clip: { name: "Memo", url: URL_MEMO }, signal })).toMatchObject({ ok: true, via: "library" });
    expect(fetch).toHaveBeenCalledTimes(1);
    expectContentInvariant(db(after));
  });
});
