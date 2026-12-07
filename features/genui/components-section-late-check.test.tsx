// @vitest-environment jsdom
//
// Add library's late answers while a check is out: 16 rows of the table in
// components-section-late.fixture.tsx.
import { afterEach, beforeEach, describe, it } from "vitest";
import { closeHarness, resetHarness } from "./components-section.fixture";
import { lateAnswer, lateAnswerRows } from "./components-section-late.fixture";

beforeEach(resetHarness);
afterEach(closeHarness);

describe("Add library's late answers while a check is out", () => {
  it.each(lateAnswerRows("Check"))("late answers: %s leaves the open panel as it was", lateAnswer);
});
