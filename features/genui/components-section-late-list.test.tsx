// @vitest-environment jsdom
//
// Add library's late answers while the plugin list is out: 16 rows of the table in
// components-section-late.fixture.tsx.
import { afterEach, beforeEach, describe, it } from "vitest";
import { closeHarness, resetHarness } from "./components-section.fixture";
import { lateAnswer, lateAnswerRows } from "./components-section-late.fixture";

beforeEach(resetHarness);
afterEach(closeHarness);

describe("Add library's late answers while the plugin list is out", () => {
  it.each(lateAnswerRows("plugin list"))("late answers: %s leaves the open panel as it was", lateAnswer);
});
