// @vitest-environment jsdom
//
// The native views are total over partial props: while a fence streams, any
// prop may be missing, empty or the wrong type, and a view must not throw.
import { cleanup, render } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { CORE_PACK, INTERACTIVE_PACK } from "../engine";
import { FENCE_VIEWS } from "./views";

afterEach(cleanup);

const renderNode = (value: unknown) => (typeof value === "string" ? value : null);
const ODD = [undefined, null, "", 0, 7, true, [], {}, ["x"], [null, 3], { type: "element" }];

describe("the native views", () => {
  // Every built-in component whose native view is here, but the Slider: it
  // reads the fence's store and throws on a range that is not one, by design
  // (its node says so); fence-reactive.test.tsx renders every prefix of its
  // example inside a fence.
  const shipped = [...CORE_PACK.components!, ...INTERACTIVE_PACK.components!].filter((d) => {
    const key = (d.implementation as { rendererKey: string }).rendererKey;
    return key in FENCE_VIEWS && key !== "interactive.slider";
  });
  for (const descriptor of shipped) {
    const key = (descriptor.implementation as { rendererKey: string }).rendererKey;
    const names = descriptor.props.map((p) => p.name);
    const example = descriptor.examples[0]!.props as Record<string, unknown>;

    it(`${key} renders every prefix of its example's arguments`, () => {
      const View = FENCE_VIEWS[key]!;
      for (let n = 0; n <= names.length; n++) {
        const props = Object.fromEntries(names.slice(0, n).map((name) => [name, example[name] ?? []]));
        expect(() => render(<View props={props} renderNode={renderNode} />), `${key} with ${n} props`).not.toThrow();
        cleanup();
      }
    });

    it(`${key} renders each prop missing or of the wrong type`, () => {
      const View = FENCE_VIEWS[key]!;
      for (const name of names) {
        for (const odd of ODD) {
          const props = { ...example, [name]: odd };
          if (odd === undefined) delete props[name];
          expect(() => render(<View props={props} renderNode={renderNode} />), `${key}.${name} = ${JSON.stringify(odd)}`).not.toThrow();
          cleanup();
        }
      }
    });
  }
});
