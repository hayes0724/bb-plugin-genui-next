// @vitest-environment jsdom
// A unit-project file that reads computed style, as backdrop.test.ts and
// surface.test.ts once did: jsdom's first getComputedStyle in a file costs
// about 0.6 s and several seconds on a busy host. Membership must flag it.
import { expect, it } from "vitest";
import { effectiveStyle } from "./style-reader";

it("reads computed style", () => {
  const element = document.createElement("div");
  element.style.opacity = "0.5";
  document.body.append(element);
  expect(effectiveStyle(element, "opacity")).toBe("0.5");
  element.remove();
});
