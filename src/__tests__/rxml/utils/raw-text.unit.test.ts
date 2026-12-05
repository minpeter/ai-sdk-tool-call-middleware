import { describe, expect, it } from "vitest";
import { parse } from "../../../rxml";
import {
  readRawStringValue,
  readRawStringValuePrefix,
} from "../../../rxml/utils/raw-text";

describe("readRawStringValue", () => {
  it.each([
    ["i &lt;= 10", "i <= 10"],
    ["Tom &amp; Jerry", "Tom & Jerry"],
    ['replace(/&/g, "&amp;")', 'replace(/&/g, "&amp;")'],
    ["<![CDATA[Tom &amp; Jerry]]>", "Tom &amp; Jerry"],
    ["a &amp; <![CDATA[<b>]]>", "a &amp; <b>"],
    ["&lt;![CDATA[x]]&gt;", "<![CDATA[x]]>"],
    ["plain", "plain"],
  ])("reads %j as %j", (raw, expected) => {
    expect(readRawStringValue(raw)).toBe(expected);
  });

  it("keeps a value raw when it holds the repair's literal-< marker", () => {
    // The repair writes the marker in place of a bare `<`.
    expect(readRawStringValue("a \uE000 b &amp; c", "\uE000")).toBe(
      "a \uE000 b &amp; c"
    );
    expect(readRawStringValue("a &amp; c", "\uE000")).toBe("a & c");
  });
});

describe("readRawStringValuePrefix", () => {
  it("is always a prefix of the final value", () => {
    const values = [
      "for (i = 0; i &lt; n; i++) x &amp;= 1;",
      'replace(/&/g, "&amp;") &lt;',
      "a &lt; b <![CDATA[&amp;]]> c",
      "<![CDATA[x &amp; y]]> &lt;",
      "&lt;![CDATA[x]]&gt;",
      "prefix &lt;![CDATA[x]]&gt;",
      "x &#60; y &#x3C; z",
    ];
    for (const value of values) {
      const final = readRawStringValue(value);
      for (let end = 0; end <= value.length; end += 1) {
        expect(
          final.startsWith(readRawStringValuePrefix(value.slice(0, end)))
        ).toBe(true);
      }
    }
  });

  it("holds back text from the first entity while undecided", () => {
    expect(readRawStringValuePrefix("i &lt;= 1")).toBe("i ");
    expect(readRawStringValuePrefix("i &lt;= 1 && x")).toBe("i &lt;= 1 && x");
  });
});

describe("rxml parse: values the model escaped", () => {
  const schema = {
    type: "object",
    properties: {
      code: { type: "string" },
      tags: { type: "array", items: { type: "string" } },
      count: { type: "number" },
      config: {
        type: "object",
        properties: { list: { type: "array", items: { type: "string" } } },
      },
    },
  };

  it("decodes fully escaped strings at every depth, raw ones stay", () => {
    expect(
      parse(
        "<code>i &lt;= 10</code><tags><item>R&amp;D</item><item>AT&T &amp;</item></tags><count>3</count><config><list><item>&lt;b&gt;</item></list></config>",
        schema
      )
    ).toEqual({
      code: "i <= 10",
      tags: ["R&D", "AT&T &amp;"],
      count: 3,
      config: { list: ["<b>"] },
    });
  });

  it("keeps CDATA content and values with a repaired bare < raw", () => {
    expect(
      parse(
        "<code>a < b &amp; c</code><tags><item><![CDATA[x &amp; y]]></item><item>a < b &amp; c</item></tags>",
        schema,
        { repair: true }
      )
    ).toEqual({ code: "a < b &amp; c", tags: ["x &amp; y", "a < b &amp; c"] });
  });
});
