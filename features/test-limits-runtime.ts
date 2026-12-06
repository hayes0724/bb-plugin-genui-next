// The setup file's runtime check, run by the real runner and the real setup
// file, for features/test-limits.test.ts (integration project) and
// features/test-limits-unit.test.ts (unit project). Not a test file itself.
//
// For each wrong limit it declares two tests that set it, one in each of
// Vitest's forms, marked `it.fails`: the setup file must fail each before its
// body runs. `it.fails` turns that expected failure into a pass, and a test
// that runs fine into a failure. `afterEach`, which runs before that flip,
// records what happened, and the last test checks it.
import { afterEach, describe, expect, it } from "vitest";
import { PROJECT_LIMITS, limitError } from "../vitest.limits";

interface Seen {
  state: string | undefined;
  errors: string[];
  limit: number | undefined;
  ran: boolean;
}

/** Declares the runtime check's rows for `project`, one pair per wrong limit (one above the project's, one below). */
export function describeRuntimeCheck(project: string, wrongLimits: readonly number[]): void {
  const limit = PROJECT_LIMITS[project]!;
  describe(`the runtime check, ${project} project`, () => {
    const seen: Record<string, Seen> = {};
    const ran = new Set<string>();
    afterEach(({ task }) => {
      seen[task.name] = {
        state: task.result?.state,
        errors: (task.result?.errors ?? []).map((error) => error.message),
        limit: task.meta.timeLimit,
        ran: ran.has(task.name),
      };
    });

    it("plain check", () => {
      ran.add("plain check");
    });

    const overrides = wrongLimits.flatMap((wrong) => {
      const options = `options override to ${wrong} ms`;
      const positional = `positional override to ${wrong} ms`;
      it.fails(options, { timeout: wrong }, () => {
        ran.add(options);
      });
      it.fails(
        positional,
        () => {
          ran.add(positional);
        },
        wrong,
      );
      return [
        { name: options, wrong },
        { name: positional, wrong },
      ];
    });

    // Reads what the tests above recorded, so it must run after them, as
    // Vitest runs a file's tests by default. Run alone (a -t filter) or
    // shuffled, it fails on what is missing.
    it("fails, at runtime, a test whose effective limit is not its project's, before its body runs", () => {
      expect(wrongLimits.some((wrong) => wrong > limit) && wrongLimits.some((wrong) => wrong < limit)).toBe(true);
      expect(seen["plain check"]).toEqual({ state: "pass", errors: [], limit, ran: true });
      for (const { name, wrong } of overrides) {
        expect(seen[name], name).toEqual({
          state: "fail",
          errors: [limitError({ name, project, timeout: wrong })],
          limit: wrong,
          ran: false,
        });
      }
    });
  });
}
