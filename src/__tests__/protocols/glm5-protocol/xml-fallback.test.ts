import type { LanguageModelV4FunctionTool } from "@ai-sdk/provider";
import { describe, expect, it, vi } from "vitest";
import { glm5Protocol } from "../../../core/protocols/glm5/protocol";
import { runProtocolTextDeltaStream } from "../cross-protocol/tool-input/streaming-events.shared";
import {
  glm5Tools,
  normalizeContentToolCalls,
  normalizeStreamToolCalls,
} from "./shared";

const ticketTools: LanguageModelV4FunctionTool[] = [
  {
    type: "function",
    name: "create_ticket",
    description: "Create an issue ticket.",
    inputSchema: {
      type: "object",
      properties: {
        title: { type: "string" },
        assignee: { anyOf: [{ type: "string" }, { type: "null" }] },
        priority: { anyOf: [{ type: "number" }, { type: "null" }] },
        tags: { type: "array", items: { type: "string" } },
        meta: {
          type: "object",
          properties: {
            draft: { type: "boolean" },
            retries: { type: "number" },
            extra: { type: "object", additionalProperties: true },
          },
          required: ["draft", "retries", "extra"],
        },
      },
      required: ["title", "assignee", "priority", "tags", "meta"],
    },
  },
  {
    type: "function",
    name: "get_weather",
    description: "Get weather for a city.",
    inputSchema: {
      type: "object",
      properties: {
        city: { type: "string" },
        unit: { type: "string", enum: ["celsius", "fahrenheit"] },
      },
      required: ["city", "unit"],
    },
  },
  {
    type: "function",
    name: "notify_user",
    description: "Notify a user.",
    inputSchema: {
      type: "object",
      properties: {
        user: { type: "string" },
        note: { anyOf: [{ type: "string" }, { type: "null" }] },
      },
      required: ["user", "note"],
    },
  },
];

// Live capture from codestral under the GLM-5.2 prompt.
const CODESTRAL_XML_ARGS_OUTPUT = [
  "<tool_call>create_ticket<title>Fix <null> & crash</title><assignee>null</assignee><priority>null</priority><tags>[]</tags><meta><draft>false</draft><retries>0</retries><extra>{}</extra></meta></tool_call>",
  "<tool_call>get_weather<city>Seoul</city><unit>celsius</unit></tool_call>",
  "<tool_call>notify_user<user>민석</user><note>null</note></tool_call>",
].join("\n");

function splitChunks(text: string, size: number): string[] {
  const chunks: string[] = [];
  for (let i = 0; i < text.length; i += size) {
    chunks.push(text.slice(i, i + size));
  }
  return chunks;
}

describe("glm5Protocol schema-property XML arguments fallback", () => {
  it("recovers live Codestral XML-tagged arguments with generate/stream parity and exact deltas", async () => {
    const expected = [
      {
        toolName: "create_ticket",
        input: {
          title: "Fix <null> & crash",
          assignee: null,
          priority: null,
          tags: [],
          meta: { draft: false, retries: 0, extra: {} },
        },
      },
      {
        toolName: "get_weather",
        input: { city: "Seoul", unit: "celsius" },
      },
      {
        toolName: "notify_user",
        input: { user: "민석", note: null },
      },
    ];

    const protocol = glm5Protocol();
    const generated = protocol.parseGeneratedText({
      text: CODESTRAL_XML_ARGS_OUTPUT,
      tools: ticketTools,
    });
    expect(normalizeContentToolCalls(generated)).toEqual(expected);

    for (const variant of [
      CODESTRAL_XML_ARGS_OUTPUT,
      CODESTRAL_XML_ARGS_OUTPUT.replace(
        "create_ticket<title>",
        "create_ticket\n<title>"
      ),
    ]) {
      for (const chunkSize of [1, 7, variant.length]) {
        const onError = vi.fn();
        const streamed = await runProtocolTextDeltaStream({
          protocol: glm5Protocol(),
          tools: ticketTools,
          chunks: splitChunks(variant, chunkSize),
          options: { onError },
        });
        expect(normalizeStreamToolCalls(streamed)).toEqual(expected);
        const toolCalls = streamed.filter((p) => p.type === "tool-call");
        for (const call of toolCalls) {
          if (call.type !== "tool-call") {
            continue;
          }
          const deltas = streamed
            .filter(
              (p) => p.type === "tool-input-delta" && p.id === call.toolCallId
            )
            .map((p) => (p as { delta: string }).delta)
            .join("");
          expect(deltas).toBe(call.input);
        }
        const mismatchCalls = onError.mock.calls.filter(([msg]) =>
          String(msg).includes("does not extend")
        );
        expect(mismatchCalls).toEqual([]);
      }
    }
  });

  it.each([
    [
      "duplicate scalar tag",
      "<tool_call>echo<message>first</message><message>second</message></tool_call>",
    ],
    ["unknown tag", "<tool_call>echo<unknown>value</unknown></tool_call>"],
    [
      "stray prose after XML tag",
      "<tool_call>echo<message>hi</message> trailing prose</tool_call>",
    ],
    ["unclosed XML tag", "<tool_call>echo<message>hi</tool_call>"],
    [
      "prototype-sensitive tag",
      "<tool_call>echo<__proto__>bad</__proto__></tool_call>",
    ],
    [
      "undeclared tool",
      "<tool_call>undeclared_fn<message>hi</message></tool_call>",
    ],
  ])("fails closed on malformed XML fallback: %s", (_label, text) => {
    const out = glm5Protocol({
      surfaceUndeclaredToolCalls: true,
    }).parseGeneratedText({
      text,
      tools: glm5Tools,
    });
    expect(normalizeContentToolCalls(out)).toEqual([]);
  });
});
