// A unit-project file that starts a child process through a local module, as
// a supply-chain or build check would. Membership must flag it.
import { expect, it } from "vitest";
import { runNode } from "./spawner";

it("starts a child process", () => {
  expect(runNode("process.stdout.write('ok')")).toBe("ok");
});
