// @vitest-environment jsdom
//
// Add library's late answers while a file read is out: 16 rows of the table in
// components-section-late.fixture.tsx.
import { readdirSync, readFileSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { closeHarness, resetHarness } from "./components-section.fixture";
import { lateAnswer, lateAnswerRows, OPS } from "./components-section-late.fixture";

beforeEach(resetHarness);
afterEach(closeHarness);

describe("Add library's late answers while a file read is out", () => {
  it.each(lateAnswerRows("file read"))("late answers: %s leaves the open panel as it was", lateAnswer);
});

it("splits the table so that every operation's rows run, once", () => {
  const files = readdirSync(__dirname).filter((name) => /^components-section-late-\w+\.test\.tsx$/.test(name));
  const ran = files.flatMap((name) => [...readFileSync(`${__dirname}/${name}`, "utf8").matchAll(/lateAnswerRows\("([^"]+)"\)/g)].map((m) => m[1]));
  expect(ran.sort()).toEqual([...OPS].sort());
  expect(OPS.flatMap((op) => lateAnswerRows(op))).toHaveLength(64);
});
