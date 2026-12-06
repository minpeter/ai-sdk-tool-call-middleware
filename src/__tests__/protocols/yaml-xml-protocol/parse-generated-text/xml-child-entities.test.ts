import type { LanguageModelV4FunctionTool } from "@ai-sdk/provider";
import { describe, expect, it } from "vitest";
import { yamlXmlProtocol } from "../../../../core/protocols/yaml-xml/protocol";
import { coerceBySchema } from "../../../../schema-coerce";

const tools: LanguageModelV4FunctionTool[] = [
  {
    type: "function",
    name: "save",
    inputSchema: {
      type: "object",
      properties: { html: { type: "string" }, code: { type: "string" } },
    },
  },
];

describe("XML-child salvage decodes only fully escaped values", () => {
  it("yaml-xml body written as XML children", () => {
    const text =
      "<save>\n<html>One &amp; two</html>\n<code>a &amp;&amp; b & c</code>\n</save>";
    const [call] = yamlXmlProtocol().parseGeneratedText({
      text,
      tools,
      options: {},
    });
    expect(JSON.parse((call as { input: string }).input)).toEqual({
      // Fully escaped: decoded. A bare `&` shows the other was written raw.
      html: "One & two",
      code: "a &amp;&amp; b & c",
    });
  });

  it("XML children inside an object-typed value", () => {
    const schema = {
      type: "object",
      properties: { a: { type: "string" }, b: { type: "string" } },
    };
    expect(
      coerceBySchema("<a>x &lt; y</a>\n<b>p & q &amp;</b>", schema)
    ).toEqual({ a: "x < y", b: "p & q &amp;" });
  });
});
