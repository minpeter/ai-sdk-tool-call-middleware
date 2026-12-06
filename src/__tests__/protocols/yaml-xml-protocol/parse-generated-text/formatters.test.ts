import type { LanguageModelV4FunctionTool } from "@ai-sdk/provider";
import { convertReadableStreamToArray } from "@ai-sdk/provider-utils/test";
import { describe, expect, it } from "vitest";
import { yamlXmlProtocol } from "../../../../core/protocols/yaml-xml/protocol";
import {
  createChunkedStream,
  pipeWithTransformer,
} from "../../../test-helpers";
import { basicTools } from "./shared";

describe("yamlXmlProtocol formatToolCall", () => {
  it("should format tool call with simple arguments", () => {
    const protocol = yamlXmlProtocol();
    const formatted = protocol.formatToolCall({
      type: "tool-call",
      toolCallId: "test-id",
      toolName: "get_weather",
      input: JSON.stringify({ location: "NYC", unit: "celsius" }),
    });

    expect(formatted).toContain("<get_weather>");
    expect(formatted).toContain("</get_weather>");
    expect(formatted).toContain("location: NYC");
    expect(formatted).toContain("unit: celsius");
  });

  it("should format tool call with empty arguments", () => {
    const protocol = yamlXmlProtocol();
    const formatted = protocol.formatToolCall({
      type: "tool-call",
      toolCallId: "test-id",
      toolName: "get_location",
      input: "{}",
    });

    expect(formatted).toContain("<get_location>");
    expect(formatted).toContain("</get_location>");
  });

  it("should format multiline values with literal block syntax", () => {
    const protocol = yamlXmlProtocol();
    const formatted = protocol.formatToolCall({
      type: "tool-call",
      toolCallId: "test-id",
      toolName: "write_file",
      input: JSON.stringify({
        file_path: "/tmp/test.txt",
        contents: "Line 1\nLine 2\nLine 3",
      }),
    });

    expect(formatted).toContain("<write_file>");
    expect(formatted).toContain("</write_file>");
    expect(formatted).toContain("file_path: /tmp/test.txt");
    expect(formatted).toContain("|");
  });
});

describe("yamlXmlProtocol formatTools", () => {
  it("should format tools using the template", () => {
    const protocol = yamlXmlProtocol();
    const formatted = protocol.formatTools({
      tools: basicTools,
      toolSystemPromptTemplate: (tools) => `Tools: ${JSON.stringify(tools)}`,
    });

    expect(formatted).toContain("get_weather");
    expect(formatted).toContain("get_location");
  });
});

describe("yamlXmlProtocol formatToolCall round trip", () => {
  const permissiveTool: LanguageModelV4FunctionTool = {
    type: "function",
    name: "probe",
    inputSchema: { type: "object", additionalProperties: true },
  };
  const tools = [permissiveTool];

  function generateInputs(text: string): unknown[] {
    return yamlXmlProtocol()
      .parseGeneratedText({ text, tools, options: {} })
      .filter((part) => part.type === "tool-call")
      .map((part) => JSON.parse((part as { input: string }).input));
  }

  async function streamInputs(text: string): Promise<unknown[]> {
    const out = await convertReadableStreamToArray(
      pipeWithTransformer(
        createChunkedStream(text),
        yamlXmlProtocol().createStreamParser({ tools, options: {} })
      )
    );
    return out
      .filter((part) => part.type === "tool-call")
      .map((part) => JSON.parse((part as { input: string }).input));
  }

  function format(input: unknown): string {
    return yamlXmlProtocol().formatToolCall({
      type: "tool-call",
      toolCallId: "call-1",
      toolName: "probe",
      // The AI SDK hands earlier calls' input over as an object in history.
      input: input as string,
    });
  }

  const sample = {
    markup: "</probe>",
    opening: "<probe>",
    spacedClose: "a </ probe > b",
    inline: "a </probe> b",
    multiline: "one\n</probe>\n<probe>\ntwo\n",
    entities: "One &amp; two &lt;b&gt; &quot;",
    html: '<p class="x">&amp;</p>',
    code: "\n\tif (a < b) {\n\t\treturn x && y;\n\t}\n\n",
    trailingNewline: "line\n",
    padded: "  padded  ",
    numericString: "000123",
    nullString: "null",
    empty: "",
    nothing: null,
    emptyList: [],
    emptyObject: {},
    nested: { a: 0, b: [{ c: [1, { d: null }], e: "</probe>" }] },
    flag: false,
    count: -12.5,
    도시: "서울",
    after: "kept",
  };

  it("reads an object input back exactly (AI SDK history shape)", async () => {
    const text = format(sample);
    expect(text).not.toContain("value:");
    expect(generateInputs(text)).toEqual([sample]);
    expect(await streamInputs(text)).toEqual([sample]);
  });

  it("reads a JSON string input back exactly", async () => {
    const text = format(JSON.stringify(sample));
    expect(generateInputs(text)).toEqual([sample]);
    expect(await streamInputs(text)).toEqual([sample]);
  });

  it("formats every tool's object input instead of a `value:` wrapper", () => {
    const text = format({ path: "test/sort.test.js", offset: 1, limit: 50 });
    expect(text).toBe(
      "<probe>\npath: test/sort.test.js\noffset: 1\nlimit: 50\n</probe>"
    );
  });

  it("keeps the tool's own tags out of the raw text", () => {
    const text = format({ v: "a </probe> b <probe> c" });
    const body = text.slice("<probe>".length, -"</probe>".length);
    expect(body).not.toContain("</probe");
    expect(body).not.toContain("<probe");
    expect(generateInputs(text)).toEqual([{ v: "a </probe> b <probe> c" }]);
  });

  it("keeps a `__proto__` key instead of dropping it", () => {
    // `JSON.parse` makes `__proto__` an own key. The parser still refuses
    // such a call, but the history must show what the model sent.
    const text = format(JSON.parse('{"__proto__":{"x":1},"a":1}'));
    expect(text).toBe("<probe>\n__proto__:\n  x: 1\na: 1\n</probe>");
    expect(format('{"v":{"__proto__":"p"}}')).toBe(
      "<probe>\nv:\n  __proto__: p\n</probe>"
    );
  });

  it("formats null and non-object inputs as an empty call", () => {
    for (const value of [null, undefined, "not json", "[1,2]", "3"]) {
      expect(generateInputs(format(value))).toEqual([{}]);
    }
  });

  it("escapes keys matching another declared tool tag so they do not hijack parsing", async () => {
    const otherTool: LanguageModelV4FunctionTool = {
      type: "function",
      name: "other",
      inputSchema: { type: "object", additionalProperties: true },
    };
    const multiTools = [permissiveTool, otherTool];
    for (const input of [{ "<other/>": "v" }, { "<other>": "v" }]) {
      const text = format(input);
      const genCalls = yamlXmlProtocol()
        .parseGeneratedText({ text, tools: multiTools, options: {} })
        .filter((part) => part.type === "tool-call")
        .map((part) => ({
          toolName: part.toolName,
          input: JSON.parse(part.input),
        }));
      expect(genCalls).toEqual([{ toolName: "probe", input }]);
      const streamParts = await convertReadableStreamToArray(
        pipeWithTransformer(
          createChunkedStream(text),
          yamlXmlProtocol().createStreamParser({
            tools: multiTools,
            options: {},
          })
        )
      );
      const streamCalls = streamParts
        .filter((part) => part.type === "tool-call")
        .map((part) => ({
          toolName: part.toolName,
          input: JSON.parse(part.input),
        }));
      expect(streamCalls).toEqual([{ toolName: "probe", input }]);
    }
  });
});
