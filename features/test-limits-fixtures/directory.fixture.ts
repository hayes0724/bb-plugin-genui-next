// Reaches the plugin entry through a directory import (its index.ts).
// Membership must flag it.
import { expect, it } from "vitest";
import { entry } from "./host-dir";

it("loads the plugin entry through a directory import", () => {
  expect(entry).toBeTypeOf("function");
});
