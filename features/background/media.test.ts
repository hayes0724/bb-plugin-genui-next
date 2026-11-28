import { describe, expect, it } from "vitest";
import { sniffMedia } from "./media";

describe("MP4 brands", () => {
  it.each(["heic", "heix", "mif1", "msf1", "avif", "avis", "M4A ", "qt  "])("rejects %s", (brand) => {
    expect(sniffMedia(Buffer.concat([Buffer.from([0, 0, 0, 24]), Buffer.from("ftyp" + brand + "0000")]))).toBeNull();
  });
  it.each(["isom", "iso2", "iso5", "iso6", "mp41", "mp42", "avc1", "dash", "M4V "])("accepts %s", (brand) => {
    expect(sniffMedia(Buffer.concat([Buffer.from([0, 0, 0, 24]), Buffer.from("ftyp" + brand + "0000")]))?.mime).toBe("video/mp4");
  });
});
