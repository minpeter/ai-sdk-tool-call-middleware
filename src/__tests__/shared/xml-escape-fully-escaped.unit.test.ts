import { describe, expect, it } from "vitest";
import {
  decodeIfFullyXmlEscaped,
  stableFullyXmlEscapedPrefix,
} from "../../shared/xml-escape";

describe("decodeIfFullyXmlEscaped", () => {
  it.each([
    // An escaper: entities and no bare `<` or `&`.
    ["for (let i = 1; i &lt;= 10; i++) {}", "for (let i = 1; i <= 10; i++) {}"],
    ["a &lt; b &amp;&amp; c > d", "a < b && c > d"],
    ["&#60;tag&#x3E;", "<tag>"],
    ["Tom &amp; Jerry", "Tom & Jerry"],
  ])("decodes a fully escaped value %j", (value, expected) => {
    expect(decodeIfFullyXmlEscaped(value)).toBe(expected);
  });

  it.each([
    // A raw writer: a bare `<` or a bare `&` shows the value is as written.
    'text.replace(/&/g, "&amp;")',
    'text.replace(/</g, "&lt;")',
    "<li>One &amp; two</li>",
    "a &lt; b && c",
    "AT&T &amp; co",
    "no entities here",
    "&lt",
    "",
  ])("keeps a raw value %j", (value) => {
    expect(decodeIfFullyXmlEscaped(value)).toBe(value);
  });
});

describe("stableFullyXmlEscapedPrefix", () => {
  it("returns everything before the first `&` while undecided", () => {
    expect(stableFullyXmlEscapedPrefix("i &lt;= 1")).toBe("i ");
    expect(stableFullyXmlEscapedPrefix("i &l")).toBe("i ");
    expect(stableFullyXmlEscapedPrefix("i &#x3")).toBe("i ");
  });

  it("returns the whole text once it is known to be raw", () => {
    expect(stableFullyXmlEscapedPrefix("a < b &lt;")).toBe("a < b &lt;");
    expect(stableFullyXmlEscapedPrefix("a && b")).toBe("a && b");
    expect(stableFullyXmlEscapedPrefix("x &lt; y &z")).toBe("x &lt; y &z");
    expect(stableFullyXmlEscapedPrefix("plain")).toBe("plain");
  });

  it("never emits text that the final decoding does not start with", () => {
    const values = [
      "i &lt;= 10 && x",
      "for (i = 0; i &lt; n; i++)",
      'replace(/&/g, "&amp;")',
      "a &amp; b",
      "x &#60; y",
    ];
    for (const value of values) {
      const final = decodeIfFullyXmlEscaped(value);
      for (let end = 0; end <= value.length; end += 1) {
        expect(
          final.startsWith(stableFullyXmlEscapedPrefix(value.slice(0, end)))
        ).toBe(true);
      }
    }
  });
});
