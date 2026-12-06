import { describe, expect, it } from "vitest";
import { z } from "zod";
import { backgroundClip } from "./preset";

const fromJson = z.fromJSONSchema(backgroundClip.jsonSchema as never);

const valid: unknown[] = [
  null,
  { name: "Matrix rain", url: "https://example.com/rain.mp4" },
  { name: "Rain", url: "http://example.com/a/b.webm?x=1" },
  { name: "Sea", file: "./assets/sea.png" },
  { name: "Sea", file: "./sea.mp4" },
  { name: "x".repeat(120), file: "./a/b/c.webp" },
];

const invalid: Array<[string, unknown]> = [
  ["no source", { name: "Sea" }],
  ["both sources", { name: "Sea", file: "./sea.png", url: "https://example.com/sea.png" }],
  ["an empty name", { name: "", file: "./sea.png" }],
  ["a blank name", { name: "   ", file: "./sea.png" }],
  ["a long name", { name: "x".repeat(121), file: "./sea.png" }],
  ["an absolute file", { name: "Sea", file: "/etc/sea.png" }],
  ["a bare file", { name: "Sea", file: "sea.png" }],
  ["a file escaping the package", { name: "Sea", file: "./../sea.png" }],
  ["a parent segment inside", { name: "Sea", file: "./assets/../../sea.png" }],
  ["a trailing parent segment", { name: "Sea", file: "./assets/.." }],
  ["a dot segment", { name: "Sea", file: "./assets/./sea.png" }],
  ["an empty segment", { name: "Sea", file: ".//sea.png" }],
  ["a backslash", { name: "Sea", file: "./assets\\sea.png" }],
  ["the package root", { name: "Sea", file: "./" }],
  ["another scheme", { name: "Sea", url: "file:///etc/passwd" }],
  ["a url with spaces", { name: "Sea", url: "https://example.com/a b.png" }],
  ["a scheme only", { name: "Sea", url: "https://" }],
  ["an extra key", { name: "Sea", file: "./sea.png", loop: true }],
  ["a string", "./sea.png"],
  ["an array", []],
  ["a number", 1],
];

describe("the clip asset", () => {
  it.each(valid.map((value) => [JSON.stringify(value), value]))("accepts %s in the validator and the JSON Schema", (_, value) => {
    expect(backgroundClip.schema.safeParse(value).success).toBe(true);
    expect(fromJson.safeParse(value).success).toBe(true);
  });

  it.each(invalid)("refuses %s in the validator and the JSON Schema", (_, value) => {
    expect(backgroundClip.schema.safeParse(value).success).toBe(false);
    expect(fromJson.safeParse(value).success).toBe(false);
  });

  it("lists its invalid examples among the refused values", () => {
    for (const value of backgroundClip.invalid) expect(backgroundClip.schema.safeParse(value).success, JSON.stringify(value)).toBe(false);
    expect(backgroundClip.schema.safeParse(backgroundClip.example).success).toBe(true);
  });

  it("names its one file or URL, and nothing for null", () => {
    expect(backgroundClip.references(null)).toEqual([]);
    expect(backgroundClip.references({ name: "Sea", file: "./sea.png" })).toEqual([{ id: "clip", kind: "file", location: "./sea.png" }]);
    expect(backgroundClip.references({ name: "Rain", url: "https://example.com/r.mp4" })).toEqual([
      { id: "clip", kind: "url", location: "https://example.com/r.mp4" },
    ]);
  });

  it("belongs to the background, which reads a version 1 null as omitted", () => {
    expect([backgroundClip.key, backgroundClip.owner, backgroundClip.v1NullMeansOmitted]).toEqual(["clip", "background", true]);
    expect(backgroundClip.objectKeys).toEqual(["name", "file", "url"]);
  });
});
