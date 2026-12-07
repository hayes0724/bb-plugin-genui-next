// @vitest-environment node
import Database from "better-sqlite3";
import { afterEach, describe, expect, it, vi } from "vitest";
import { MIGRATIONS } from "../../migrations";
import { DENIED_POLICY, projectAllowed, readPolicy, updatePolicy } from "./policy";

const opened: Database.Database[] = [];
afterEach(() => opened.splice(0).forEach((db) => db.close()));

function database(): Database.Database {
  const db = new Database(":memory:");
  opened.push(db);
  for (const statement of MIGRATIONS) db.exec(statement);
  return db;
}

const setRow = (db: Database.Database, enabled: unknown, projects: unknown, revision: unknown) =>
  db.prepare("UPDATE genui_agent_policy SET enabled = ?, projects = ?, revision = ? WHERE id = 1").run(enabled, projects, revision);

describe("the agent policy", () => {
  it("starts on, with no project listed: installed but silent", () => {
    expect(readPolicy(database())).toEqual({ enabled: true, projects: [], revision: 1 });
  });

  it("counts one revision per write that changes something, and none for one that does not", () => {
    const db = database();
    expect(updatePolicy(db, 1, { project: "p-b", on: true })).toEqual({ ok: true, policy: { enabled: true, projects: ["p-b"], revision: 2 } });
    expect(updatePolicy(db, 2, { project: "p-a", on: true })).toEqual({ ok: true, policy: { enabled: true, projects: ["p-a", "p-b"], revision: 3 } });
    expect(updatePolicy(db, 3, { project: "p-a", on: true })).toEqual({ ok: true, policy: { enabled: true, projects: ["p-a", "p-b"], revision: 3 } });
    expect(updatePolicy(db, 3, { enabled: false })).toEqual({ ok: true, policy: { enabled: false, projects: ["p-a", "p-b"], revision: 4 } });
    expect(updatePolicy(db, 4, { project: "p-b", on: false })).toEqual({ ok: true, policy: { enabled: false, projects: ["p-a"], revision: 5 } });
    expect(updatePolicy(db, 5, { all: true })).toEqual({ ok: true, policy: { enabled: false, projects: "all", revision: 6 } });
    expect(updatePolicy(db, 6, { all: false })).toEqual({ ok: true, policy: { enabled: false, projects: [], revision: 7 } });
    expect(readPolicy(db)).toEqual({ enabled: false, projects: [], revision: 7 });
  });

  it("refuses a write against a revision that is not the current one, and changes nothing", () => {
    const db = database();
    updatePolicy(db, 1, { enabled: false });
    expect(updatePolicy(db, 1, { enabled: true })).toEqual({ ok: false, code: "stale", revision: 2 });
    expect(readPolicy(db)).toEqual({ enabled: false, projects: [], revision: 2 });
  });

  it("refuses to turn one project off while every project is on, since it cannot list the rest", () => {
    const db = database();
    updatePolicy(db, 1, { all: true });
    expect(updatePolicy(db, 2, { project: "p-a", on: false })).toEqual({ ok: false, code: "all-projects", revision: 2 });
    expect(updatePolicy(db, 2, { project: "p-a", on: true })).toEqual({ ok: true, policy: { enabled: true, projects: "all", revision: 2 } });
  });

  it("refuses a project ID that is empty or too long, and a list over its bound", () => {
    const db = database();
    expect(updatePolicy(db, 1, { project: "", on: true })).toEqual({ ok: false, code: "invalid", revision: 1 });
    expect(updatePolicy(db, 1, { project: "p".repeat(129), on: true })).toEqual({ ok: false, code: "invalid", revision: 1 });
    expect(updatePolicy(db, 1, { project: "p".repeat(128), on: true })).toMatchObject({ ok: true });
    const many = JSON.stringify(Array.from({ length: 1_024 }, (_, i) => `p${String(i).padStart(4, "0")}`));
    setRow(db, 1, many, 9);
    expect(readPolicy(db).projects).toHaveLength(1_024);
    expect(updatePolicy(db, 9, { project: "zz", on: true })).toEqual({ ok: false, code: "invalid", revision: 9 });
  });

  it.each([
    ["enabled not 0 or 1", 2, "[]", 3],
    ["enabled as text", "yes", "[]", 3],
    ["projects not JSON", 1, "[", 3],
    ["projects an object", 1, '{"a":1}', 3],
    ["projects with a number", 1, '["a", 1]', 3],
    ["projects with a duplicate", 1, '["a", "a"]', 3],
    ["projects a word other than all", 1, '"some"', 3],
    ["revision zero", 1, "[]", 0],
    ["revision a fraction", 1, "[]", 1.5],
  ])("reads a malformed row (%s) as denied, and says so", (_, enabled, projects, revision) => {
    const db = database();
    setRow(db, enabled, projects, revision);
    const malformed = vi.fn();
    expect(readPolicy(db, malformed)).toEqual(DENIED_POLICY);
    expect(malformed).toHaveBeenCalledTimes(1);
  });

  it("reads a missing row as denied, and refuses writes until it is back", () => {
    const db = database();
    db.prepare("DELETE FROM genui_agent_policy").run();
    expect(readPolicy(db)).toEqual(DENIED_POLICY);
    expect(updatePolicy(db, 0, { enabled: true })).toEqual({ ok: false, code: "stale", revision: 0 });
  });

  it("allows a project when the master is on and it is listed, or every project is", () => {
    expect(projectAllowed({ enabled: true, projects: ["p-a"], revision: 2 }, "p-a")).toBe(true);
    expect(projectAllowed({ enabled: true, projects: ["p-a"], revision: 2 }, "p-b")).toBe(false);
    expect(projectAllowed({ enabled: true, projects: "all", revision: 2 }, "p-b")).toBe(true);
    expect(projectAllowed({ enabled: false, projects: "all", revision: 2 }, "p-b")).toBe(false);
    expect(projectAllowed(DENIED_POLICY, "p-a")).toBe(false);
  });
});
