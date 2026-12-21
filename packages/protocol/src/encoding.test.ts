import { expect, it } from "vitest";
import { base64, base64url, fromBase64, fromBase64url } from "./encoding.js";

it("keeps standard padding and unpadded URL-safe encodings distinct", () => {
  const bytes = Uint8Array.of(0xfb, 0xff, 0xff, 0xf8, 0x00);
  for (let size = 0; size <= bytes.length; size++) {
    const input = bytes.subarray(0, size);
    const standard = Buffer.from(input).toString("base64");
    const url = Buffer.from(input).toString("base64url");
    expect(base64(input)).toBe(standard);
    expect(base64url(input)).toBe(url);
    expect(fromBase64(standard)).toEqual(input);
    expect(fromBase64url(url)).toEqual(input);
  }
});
