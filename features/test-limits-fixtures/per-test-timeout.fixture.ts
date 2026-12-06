// A unit test that raises its own limit with Vitest's options argument, and
// one with the positional form. Both must fail at runtime; the plain one passes.
import { expect, it } from "vitest";

it("plain check", () => {
  expect(1 + 1).toBe(2);
});

it("options override", { timeout: 30_000 }, () => {
  expect(true).toBe(true);
});

it("positional override", () => {
  expect(true).toBe(true);
}, 30_000);
