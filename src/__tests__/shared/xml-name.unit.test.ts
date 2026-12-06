import { describe, expect, it } from "vitest";
import { xmlNameCharsEndAt, xmlNameEndAt } from "../../shared/xml-name";

describe("shared XML name rule", () => {
  it.each([
    ["user.id", 7],
    ["café", 4],
    ["도시", 2],
    ["𐐀", 2], // one code point, two UTF-16 units
    ["a-b:c_d", 7],
  ])("reads the whole name %s", (name, end) => {
    expect(xmlNameEndAt(`<${name}>`, 1)).toBe(end + 1);
  });

  it("stops at characters that cannot be in a name", () => {
    expect(xmlNameEndAt("<b) x", 1)).toBe(2);
    expect(xmlNameEndAt("<a b>", 1)).toBe(2);
    expect(xmlNameEndAt("<a/>", 1)).toBe(2);
  });

  it("requires a valid first character", () => {
    expect(xmlNameEndAt("<0a>", 1)).toBe(1);
    expect(xmlNameEndAt("<.a>", 1)).toBe(1);
    expect(xmlNameEndAt("<١>", 1)).toBe(1); // Arabic-Indic digit
    expect(xmlNameEndAt("<>", 1)).toBe(1);
  });

  it("reads name characters without a start rule for repairs", () => {
    expect(xmlNameCharsEndAt("</0>", 2)).toBe(3);
    expect(xmlNameCharsEndAt("</ x>", 2)).toBe(2);
    expect(xmlNameCharsEndAt("<𐐀.b>", 1)).toBe(5);
  });

  it("returns the position unchanged at or past the end of the input", () => {
    expect(xmlNameEndAt("<a", 2)).toBe(2);
    expect(xmlNameCharsEndAt("<a", 2)).toBe(2);
    expect(xmlNameCharsEndAt("<a", 5)).toBe(5);
  });
});
