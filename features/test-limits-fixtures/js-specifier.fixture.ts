// Reaches the plugin entry through a local module imported with a .js
// specifier, as components/ui/input.tsx imports its siblings. Membership must flag it.
import { expect, it } from "vitest";
import { entry } from "./host.js";

it("loads the plugin entry through a .js specifier", () => {
  expect(entry).toBeTypeOf("function");
});
