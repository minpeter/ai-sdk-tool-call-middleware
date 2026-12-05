import type { LanguageModelV4FunctionTool } from "@ai-sdk/provider";
import { describe, expect, it } from "vitest";
import { morphXmlProtocol } from "../../../../core/protocols/morph-xml/protocol";
import { runProtocolTextDeltaStream } from "../../cross-protocol/tool-input/streaming-events.shared";

function toolWith(key: string): LanguageModelV4FunctionTool[] {
  return [
    {
      type: "function",
      name: "book",
      inputSchema: {
        type: "object",
        properties: { [key]: { type: "string" }, x: { type: "string" } },
      },
    },
  ];
}

function inputsOf(parts: ReadonlyArray<{ type: string; input?: unknown }>) {
  return parts.flatMap((part) =>
    part.type === "tool-call" ? [JSON.parse(String(part.input))] : []
  );
}

describe("morphXmlProtocol property names its formatter writes", () => {
  // Names the rxml tokenizer accepts but a narrow ASCII name rule did not:
  // `.` and letters outside ASCII, at the start or after it.
  const keys = ["user.id", "file.path", "café", "도시", "ville_é.code", "𐐀"];

  for (const key of keys) {
    const input = { [key]: "u1", x: "1" };
    const text = morphXmlProtocol().formatToolCall({
      type: "tool-call",
      toolCallId: "call",
      toolName: "book",
      input: JSON.stringify(input),
    });

    it(`round-trips ${JSON.stringify(key)} in generate`, () => {
      const out = morphXmlProtocol().parseGeneratedText({
        text,
        tools: toolWith(key),
        options: {},
      });
      expect(inputsOf(out)).toEqual([input]);
    });

    it(`round-trips ${JSON.stringify(key)} in stream`, async () => {
      const parts = await runProtocolTextDeltaStream({
        protocol: morphXmlProtocol(),
        tools: toolWith(key),
        chunks: text.split(""),
      });
      expect(inputsOf(parts)).toEqual([input]);
    });
  }
});
