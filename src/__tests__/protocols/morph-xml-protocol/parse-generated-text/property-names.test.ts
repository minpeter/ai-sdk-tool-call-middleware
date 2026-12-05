import type { LanguageModelV4FunctionTool } from "@ai-sdk/provider";
import { describe, expect, it } from "vitest";
import { morphXmlProtocol } from "../../../../core/protocols/morph-xml/protocol";
import { runProtocolTextDeltaStream } from "../../cross-protocol/tool-input/streaming-events.shared";

function toolWith(
  key: string,
  type: "string" | "number" = "string",
  name = "book"
): LanguageModelV4FunctionTool[] {
  return [
    {
      type: "function",
      name,
      inputSchema: {
        type: "object",
        properties: { [key]: { type }, x: { type: "string" } },
      },
    },
  ];
}

function inputsOf(parts: ReadonlyArray<{ type: string; input?: unknown }>) {
  return parts.flatMap((part) =>
    part.type === "tool-call" ? [JSON.parse(String(part.input))] : []
  );
}

function format(input: Record<string, unknown>, toolName = "book") {
  return morphXmlProtocol().formatToolCall({
    type: "tool-call",
    toolCallId: "call",
    toolName,
    input: JSON.stringify(input),
  });
}

async function generateAndStream(
  text: string,
  tools: LanguageModelV4FunctionTool[]
) {
  const generated = inputsOf(
    morphXmlProtocol().parseGeneratedText({ text, tools, options: {} })
  );
  const streamed = inputsOf(
    await runProtocolTextDeltaStream({
      protocol: morphXmlProtocol(),
      tools,
      chunks: text.split(""),
    })
  );
  return { generated, streamed };
}

// Names the rxml tokenizer accepts but a narrow ASCII name rule did not:
// `.` and letters outside ASCII, at the start or after it.
const KEYS = ["user.id", "file.path", "café", "도시", "ville_é.code", "𐐀"];

describe("morphXmlProtocol property names its formatter writes", () => {
  for (const key of KEYS) {
    it(`round-trips ${JSON.stringify(key)} in generate and stream`, async () => {
      const input = { [key]: "u1", x: "1" };
      const { generated, streamed } = await generateAndStream(
        format(input),
        toolWith(key)
      );
      expect(generated).toEqual([input]);
      expect(streamed).toEqual([input]);
    });

    it(`keeps a string value under ${JSON.stringify(key)} exactly`, async () => {
      // Whitespace survives the formatter round trip, as for ASCII names.
      const input = { [key]: "\n  keep  indent\n" };
      const { generated, streamed } = await generateAndStream(
        format(input),
        toolWith(key)
      );
      expect(generated).toEqual([input]);
      expect(streamed).toEqual([input]);

      // Raw markup a model writes inside a string value is kept as text.
      const raw = `<book><${key}>use <b>bold</b> here</${key}></book>`;
      expect(
        inputsOf(
          morphXmlProtocol().parseGeneratedText({
            text: raw,
            tools: toolWith(key),
            options: {},
          })
        )
      ).toEqual([{ [key]: "use <b>bold</b> here" }]);
    });
  }

  it.each([
    ["도시", "xy"],
    ["café", "cafe"],
  ])(
    "streams %s as incrementally as the ASCII name %s",
    async (name, ascii) => {
      const deltas = async (key: string) => {
        const text = `<book>\n  <${key}>${"abcdefghij".repeat(30)}</${key}>\n  <x>1</x>\n</book>`;
        const parts = await runProtocolTextDeltaStream({
          protocol: morphXmlProtocol(),
          tools: toolWith(key),
          chunks: text.match(/[\s\S]{1,7}/g) ?? [],
        });
        return parts.filter((part) => part.type === "tool-input-delta").length;
      };
      const asciiDeltas = await deltas(ascii);
      // Several progress events, not just the final input.
      expect(asciiDeltas).toBeGreaterThan(2);
      expect(await deltas(name)).toBe(asciiDeltas);
    }
  );

  it.each(["files.read", "도구", "café_v2"])(
    "finds the tool %s in generate and stream",
    async (toolName) => {
      const input = { x: "1" };
      const { generated, streamed } = await generateAndStream(
        format(input, toolName),
        toolWith("y", "string", toolName)
      );
      expect(generated).toEqual([input]);
      expect(streamed).toEqual([input]);
    }
  );
});
