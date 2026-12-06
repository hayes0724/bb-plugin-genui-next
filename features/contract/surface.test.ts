// @vitest-environment jsdom
import { afterEach, describe, expect, it } from "vitest";
import { effectiveStyle, neutralize, readSurface, type SurfaceReading } from "./surface";

function page(css: string, html: string) {
  const style = document.createElement("style");
  style.textContent = css;
  document.head.append(style);
  document.body.innerHTML = html;
}

afterEach(() => {
  document.head.innerHTML = "";
  document.body.innerHTML = "";
});

describe("effectiveStyle", () => {
  it("applies the cascade and substitutes var() with the element's inherited custom properties", () => {
    page(
      `:root { --ink: blue; } .host { --o: 0.4; } .layer { opacity: var(--o, 1); color: var(--ink); }`,
      `<div class="host"><div class="layer"></div></div><div class="layer" id="bare"></div>`,
    );
    expect(effectiveStyle(document.querySelector(".host .layer")!, "opacity")).toBe("0.4");
    expect(effectiveStyle(document.querySelector(".host .layer")!, "color")).toBe("blue");
    // Outside the host the variable is missing, so the fallback applies.
    expect(effectiveStyle(document.getElementById("bare")!, "opacity")).toBe("1");
  });

  it("resolves nested fallbacks and var() inside functions", () => {
    page(
      `.a { --g: 0.5; background: color-mix(in oklab, var(--bg, var(--base, white)) calc(100% - var(--g, 0) * 45%), transparent); }`,
      `<div class="a"></div>`,
    );
    expect(effectiveStyle(document.querySelector(".a")!, "background")).toBe(
      "color-mix(in oklab, white calc(100% - 0.5 * 45%), transparent)",
    );
  });

  it("treats a missing variable without a fallback as no value; an undeclared property reads its initial value", () => {
    page(`.a { backdrop-filter: blur(calc(var(--missing) * 16px)); }`, `<div class="a"></div><div class="b"></div>`);
    expect(effectiveStyle(document.querySelector(".a")!, "backdrop-filter")).toBe("");
    expect(effectiveStyle(document.querySelector(".b")!, "backdrop-filter")).toBe("none");
  });

  it("stops on a variable that refers to itself", () => {
    page(`.a { --x: var(--x); opacity: var(--x, 1); }`, `<div class="a"></div>`);
    expect(effectiveStyle(document.querySelector(".a")!, "opacity")).toBe("");
  });
});

describe("readSurface", () => {
  it("reads a CSS property, presence or a DOM property of the consumer", () => {
    page(`.v { object-fit: contain; }`, `<video class="v"></video>`);
    expect(readSurface({ consumer: ".v", read: { css: "object-fit" }, atDefault: "", atSample: "" })).toBe("contain");
    expect(readSurface({ consumer: ".v", read: { present: true }, atDefault: true, atSample: true })).toBe(true);
    expect(readSurface({ consumer: ".nope", read: { present: true }, atDefault: true, atSample: true })).toBe(false);
    expect(readSurface({ consumer: ".v", read: { dom: "tagName" }, atDefault: "", atSample: "" })).toBe("VIDEO");
  });

  it("reports a missing or ambiguous consumer instead of a value", () => {
    page("", `<div class="x"></div><div class="x"></div>`);
    expect(readSurface({ consumer: ".nope", read: { css: "opacity" }, atDefault: "", atSample: "" })).toBe("<0 consumers>");
    expect(readSurface({ consumer: ".x", read: { dom: "id" }, atDefault: "", atSample: "" })).toBe("<2 consumers>");
  });
});

describe("neutralize", () => {
  it("disables the consuming rule for a CSS reading until restored", () => {
    page(`.layer { opacity: 0.4; }`, `<div class="layer"></div>`);
    const reading: SurfaceReading = { consumer: ".layer", read: { css: "opacity" }, atDefault: "1", atSample: "0.4" };
    const restore = neutralize(reading);
    expect(readSurface(reading)).not.toBe("0.4");
    restore();
    expect(readSurface(reading)).toBe("0.4");
  });
});
