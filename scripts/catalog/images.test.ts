import { describe, expect, it } from "vitest";
import { imageType, imageWidth, svgProblem, typeOfExtension } from "./images";
import { jpeg, png, webp } from "./test-images";

describe("image headers", () => {
  it.each([
    ["png", png(1600, 900), 1600],
    ["jpeg", jpeg(1280, 720), 1280],
    ["webp", webp(2048, 1024), 2048],
  ] as const)("reads a %s's type and width from its bytes", (type, bytes, width) => {
    expect(imageType(bytes)).toBe(type);
    expect(imageWidth(bytes, type)).toBe(width);
  });

  it("reads the width of simple (VP8) and lossless (VP8L) WebP", () => {
    const lossy = webp(1, 1);
    lossy.write("VP8 ", 12, "ascii");
    lossy.writeUInt16LE(1300, 26);
    expect(imageWidth(lossy, "webp")).toBe(1300);
    const lossless = webp(1, 1);
    lossless.write("VP8L", 12, "ascii");
    lossless[21] = (1499 & 0xff);
    lossless[22] = (1499 >> 8) & 0x3f;
    expect(imageWidth(lossless, "webp")).toBe(1500);
  });

  it("skips JPEG segments before the frame header", () => {
    const app0 = Buffer.from([0xff, 0xe0, 0x00, 0x04, 0x00, 0x00]);
    const bytes = jpeg(1920, 1080);
    expect(imageWidth(Buffer.concat([bytes.subarray(0, 2), app0, bytes.subarray(2)]), "jpeg")).toBe(1920);
  });

  it("knows SVG text and refuses scripts, handlers and external loads", () => {
    const svg = (body: string) => Buffer.from(`<?xml version="1.0"?>\n<!-- icon -->\n<svg xmlns="http://www.w3.org/2000/svg">${body}</svg>`);
    expect(imageType(svg(""))).toBe("svg");
    expect(svgProblem(svg("<path d='M0 0'/>"))).toBeNull();
    expect(svgProblem(svg("<script>x()</script>"))).toMatch(/script/);
    expect(svgProblem(svg("<rect onload='x()'/>"))).toMatch(/handler/);
    expect(svgProblem(svg("<image href='https://example.com/a.png'/>"))).toMatch(/external/);
    expect(svgProblem(svg("<a href='javascript:x()'/>"))).toMatch(/javascript/);
    expect(imageType(Buffer.from("<html><svg/></html>"))).toBeNull();
  });

  it("maps extensions, not bytes, to the type a name promises", () => {
    expect(["a.PNG", "b.jpg", "c.jpeg", "d.webp", "e.svg", "f.gif"].map(typeOfExtension)).toEqual(["png", "jpeg", "jpeg", "webp", "svg", null]);
  });
});
