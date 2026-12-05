import type { LanguageModelV4FunctionTool } from "@ai-sdk/provider";
import { describe, expect, it } from "vitest";
import { yamlXmlProtocol } from "../../../../core/protocols/yaml-xml/protocol";
import { runProtocolTextDeltaStream } from "../../cross-protocol/tool-input/streaming-events.shared";

function toolNamed(name: string): LanguageModelV4FunctionTool[] {
  return [
    {
      type: "function",
      name,
      inputSchema: { type: "object", properties: { path: { type: "string" } } },
    },
  ];
}

function callsOf(
  parts: ReadonlyArray<{ type: string; toolName?: string; input?: unknown }>
) {
  return parts.flatMap((part) =>
    part.type === "tool-call"
      ? [{ toolName: part.toolName, input: JSON.parse(String(part.input)) }]
      : []
  );
}

describe("yamlXmlProtocol tool names with `.` or letters outside ASCII", () => {
  it.each(["files.read", "도구", "café_v2"])(
    "finds %s in generate and stream",
    async (name) => {
      const tools = toolNamed(name);
      const text = yamlXmlProtocol().formatToolCall({
        type: "tool-call",
        toolCallId: "call",
        toolName: name,
        input: JSON.stringify({ path: "/a" }),
      });
      const expected = [{ toolName: name, input: { path: "/a" } }];
      expect(
        callsOf(
          yamlXmlProtocol().parseGeneratedText({ text, tools, options: {} })
        )
      ).toEqual(expected);
      expect(
        callsOf(
          await runProtocolTextDeltaStream({
            protocol: yamlXmlProtocol(),
            tools,
            chunks: text.split(""),
          })
        )
      ).toEqual(expected);
    }
  );

  it("does not take a longer dotted tag for a shorter tool name", () => {
    const text = "<files.read>\npath: /a\n</files.read>";
    expect(
      callsOf(
        yamlXmlProtocol().parseGeneratedText({
          text,
          tools: toolNamed("files"),
          options: {},
        })
      )
    ).toEqual([]);
  });
});
