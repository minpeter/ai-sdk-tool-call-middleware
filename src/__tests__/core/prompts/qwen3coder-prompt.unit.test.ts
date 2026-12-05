import type { LanguageModelV4FunctionTool } from "@ai-sdk/provider";
import type { ToolResultPart } from "@ai-sdk/provider-utils";
import { describe, expect, it } from "vitest";
import {
  createQwen3CoderXmlToolResponseFormatter,
  formatToolResponseAsQwen3CoderXml,
  qwen3coderSystemPromptTemplate,
} from "../../../core/prompts/qwen3coder-prompt";

describe("qwen3coderSystemPromptTemplate", () => {
  it("renders the Qwen3-Coder tools section without chat-role wrappers", () => {
    const tools: LanguageModelV4FunctionTool[] = [
      {
        type: "function",
        name: "get_weather",
        description: "  Weather lookup  ",
        inputSchema: {
          type: "object",
          properties: {
            city: {
              type: "string",
              description: "  City name  ",
            },
            strict: {
              type: "boolean",
              default: false,
            },
          },
          required: ["city"],
          additionalProperties: false,
        },
      },
    ];

    const prompt = qwen3coderSystemPromptTemplate(tools);

    expect(
      prompt.startsWith(
        '# Tools\n\nYou have access to the following functions:\n\n<tools>\n<function>\n<name>get_weather</name>\n<description>Weather lookup</description>\n<parameters>\n<parameter>\n<name>city</name>\n<type>string</type>\n<description>City name</description>\n</parameter>\n<parameter>\n<name>strict</name>\n<type>boolean</type>\n<default>False</default>\n</parameter>\n<required>["city"]</required>\n<additionalProperties>False</additionalProperties>\n</parameters>\n</function>\n</tools>\n\nIf you choose to call a function ONLY reply in the following format with NO suffix:'
      )
    ).toBe(true);
    expect(prompt).toContain("<IMPORTANT>");
    expect(prompt).toContain("</IMPORTANT>");
    expect(prompt).not.toContain("<|im_start|>");
    expect(prompt).not.toContain("<|im_end|>");
  });

  it("returns empty string when no tools are provided", () => {
    expect(qwen3coderSystemPromptTemplate([])).toBe("");
  });

  it("escapes XML-sensitive values and renders non-XML extra keys safely", () => {
    const tools: LanguageModelV4FunctionTool[] = [
      {
        type: "function",
        name: "get_weather",
        description: "A < B & C",
        inputSchema: {
          type: "object",
          properties: {
            "city<name": {
              type: "string",
              description: "x < y & z",
            },
          },
          required: ["city<name"],
          $schema: "https://example.com/schema?x=1&y=<z>",
        },
      },
    ];

    const prompt = qwen3coderSystemPromptTemplate(tools);

    expect(prompt).toContain("<description>A &lt; B &amp; C</description>");
    expect(prompt).toContain("<name>city&lt;name</name>");
    expect(prompt).toContain("<description>x &lt; y &amp; z</description>");
    expect(prompt).toContain('<required>["city&lt;name"]</required>');
    expect(prompt).toContain(
      '<property name="$schema">https://example.com/schema?x=1&amp;y=&lt;z></property>'
    );
    expect(prompt).not.toContain("<$schema>");
  });

  it("renders Input Examples from tool.inputExamples", () => {
    const prompt = qwen3coderSystemPromptTemplate([
      {
        type: "function",
        name: "get_weather",
        description: "Get weather by city",
        inputSchema: {
          type: "object",
          properties: {
            city: { type: "string" },
            unit: { type: "string" },
          },
          required: ["city"],
        },
        inputExamples: [
          {
            input: {
              city: "Seoul",
              unit: "celsius",
            },
          },
        ],
      } satisfies LanguageModelV4FunctionTool & {
        inputExamples: Array<{ input: unknown }>;
      },
    ]);

    expect(prompt).toContain("# Input Examples");
    expect(prompt).toContain("Tool: get_weather");
    expect(prompt).toContain("<tool_call>");
    expect(prompt).toContain("<function=get_weather>");
    expect(prompt).toContain("<parameter=city>");
    expect(prompt).toContain("Seoul");
  });

  it("renders Input Examples values raw, the way the parser reads them", () => {
    const prompt = qwen3coderSystemPromptTemplate([
      {
        type: "function",
        name: "run",
        inputSchema: {
          type: "object",
          properties: { code: { type: "string" }, tags: { type: "array" } },
        },
        inputExamples: [
          {
            input: {
              code: "if (a < b && c) { x = '&amp;'; }",
              tags: ["</parameter>"],
            },
          },
        ],
      } satisfies LanguageModelV4FunctionTool & {
        inputExamples: Array<{ input: unknown }>;
      },
    ]);

    // No entity escaping: the parser keeps values raw.
    expect(prompt).toContain(
      "<parameter=code>\nif (a < b && c) { x = '&amp;'; }\n</parameter>"
    );
    expect(prompt).toContain(
      '<parameter=tags>\n<![CDATA[["</parameter>"]]]>\n</parameter>'
    );
  });

  it("writes an Input Examples value the parser would decode in CDATA", () => {
    const prompt = qwen3coderSystemPromptTemplate([
      {
        type: "function",
        name: "run",
        inputSchema: {
          type: "object",
          properties: { title: { type: "string" } },
        },
        inputExamples: [{ input: { title: "Tom &amp; Jerry" } }],
      } satisfies LanguageModelV4FunctionTool & {
        inputExamples: Array<{ input: unknown }>;
      },
    ]);

    // Written bare, the parser would read it as escaped `Tom & Jerry`.
    expect(prompt).toContain(
      "<parameter=title>\n<![CDATA[Tom &amp; Jerry]]>\n</parameter>"
    );
  });
});

describe("formatToolResponseAsQwen3CoderXml", () => {
  it("formats object result as raw JSON text within <tool_response>", () => {
    const result = formatToolResponseAsQwen3CoderXml({
      type: "tool-result",
      toolCallId: "tc1",
      toolName: "get_weather",
      output: { type: "json", value: { temperature: 21 } },
    } satisfies ToolResultPart);

    expect(result).toBe(
      `<tool_response>\n{"temperature":21}\n</tool_response>`
    );
  });

  it("preserves text result verbatim within <tool_response>", () => {
    const result = formatToolResponseAsQwen3CoderXml({
      type: "tool-result",
      toolCallId: "tc1",
      toolName: "get_weather",
      output: { type: "text", value: "ok" },
    } satisfies ToolResultPart);

    expect(result).toBe("<tool_response>\nok\n</tool_response>");
  });

  it("factory supports auto media strategy with enabled image capability", () => {
    const formatter = createQwen3CoderXmlToolResponseFormatter({
      mediaStrategy: {
        mode: "auto",
        capabilities: { image: true },
      },
    });

    const result = formatter({
      type: "tool-result",
      toolCallId: "tc1",
      toolName: "vision",
      output: {
        type: "content",
        value: [{ type: "image-url", url: "https://example.com/a.png" }],
      },
    } satisfies ToolResultPart);

    expect(result).toBe(
      '<tool_response>\n[{"type":"image-url","url":"https://example.com/a.png"}]\n</tool_response>'
    );
  });
});
