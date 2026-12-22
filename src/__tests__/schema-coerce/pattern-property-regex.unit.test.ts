import { describe, expect, it } from "vitest";
import { compileSafePatternPropertyRegex } from "../../schema-coerce";

describe("compileSafePatternPropertyRegex", () => {
  it("accepts non-capturing group prefixes as safe syntax", () => {
    const regex = compileSafePatternPropertyRegex("^(?:x-)+$");
    expect(regex).toBeInstanceOf(RegExp);
    expect(regex?.test("x-")).toBe(true);
  });

  it("accepts safe linear delimited slug patterns and Unicode property escapes", () => {
    const slug = compileSafePatternPropertyRegex("^[a-z0-9]+(?:-[a-z0-9]+)*$");
    expect(slug).toBeInstanceOf(RegExp);
    expect(slug?.test("my-cool-slug-1")).toBe(true);
    expect(slug?.test("Bad Slug!")).toBe(false);

    const unicode = compileSafePatternPropertyRegex("^\\p{L}+(?:-[\\p{L}]+)*$");
    expect(unicode).toBeInstanceOf(RegExp);
    expect(unicode?.test("한글-café")).toBe(true);
    expect(unicode?.test("12345")).toBe(false);
  });

  it("rejects nested ReDoS, quantified alternation, bounded nesting, and polynomial adjacent quantifiers", () => {
    expect(compileSafePatternPropertyRegex("^((a+))+$")).toBeNull();
    expect(compileSafePatternPropertyRegex("^(a|a)*$")).toBeNull();
    expect(compileSafePatternPropertyRegex("(a{1,5}){1,5}")).toBeNull();
    expect(compileSafePatternPropertyRegex("\\w+\\w+x")).toBeNull();
    expect(compileSafePatternPropertyRegex("^(?:-[a-z0-9-]+)*$")).toBeNull();
  });
});
