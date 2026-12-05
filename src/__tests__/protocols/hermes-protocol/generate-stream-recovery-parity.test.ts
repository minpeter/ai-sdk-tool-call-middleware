import type {
  LanguageModelV4FunctionTool,
  LanguageModelV4StreamPart,
} from "@ai-sdk/provider";
import { convertReadableStreamToArray } from "@ai-sdk/provider-utils/test";
import { describe, expect, it, vi } from "vitest";
import { hermesProtocol } from "../../../core/protocols/hermes/protocol";
import { originalToolsSchema } from "../../../core/utils/transport/provider-options";
import { wrapGenerate } from "../../../generate-handler";
import { wrapStream } from "../../../stream-handler";
import { stopFinishReason, zeroUsage } from "../../test-helpers";

const tools: LanguageModelV4FunctionTool[] = [
  {
    type: "function",
    name: "list_orders",
    inputSchema: {
      type: "object",
      properties: { customer_id: { type: "string" } },
      required: ["customer_id"],
    },
  },
  {
    type: "function",
    name: "tool_search",
    inputSchema: {
      type: "object",
      properties: { query: { type: "string" } },
      required: ["query"],
    },
  },
];

const params = {
  providerOptions: {
    toolCallMiddleware: {
      _internal: { originalTools: originalToolsSchema.encode(tools) },
    },
  },
};

// Verbatim live outputs: DeepSeek mixed its native DSML tokens into hermes.
const BARE_JSON_IN_DSML =
  '\n\n<｜DSML｜ calls>\n<｜DSML｜ invoke name="tool_call">\n{"name": "list_orders", "arguments": {"customer_id": "C-1001"}}</｜DSML｜ parameter>\n</｜DSML｜ invoke>\n</｜DSML｜ calls>';
const SECOND_CALL_CLOSED_BY_DSML =
  '<tool_call>\n{"name": "tool_search", "arguments": {"query": "convert currency USD to KRW exchange rate"}}\n</tool_call>\n<tool_call>\n{"name": "tool_search", "arguments": {"query": "create calendar event title time duration"}}\n</｜DSML｜ parameter>\n</｜DSML｜ invoke>\n';

interface Call {
  input: unknown;
  toolName: string;
}

async function generateCalls(text: string): Promise<Call[]> {
  const result = await wrapGenerate({
    protocol: hermesProtocol(),
    doGenerate: vi.fn().mockResolvedValue({
      content: [{ type: "text", text }],
      finishReason: stopFinishReason,
      usage: zeroUsage,
      warnings: [],
    }),
    params,
  });
  return result.content
    .filter((part) => part.type === "tool-call")
    .map((part) => ({
      toolName: (part as { toolName: string }).toolName,
      input: JSON.parse((part as { input: string }).input),
    }));
}

async function streamCalls(text: string, chunkSize: number): Promise<Call[]> {
  const parts: LanguageModelV4StreamPart[] = [
    { type: "stream-start", warnings: [] },
    { type: "text-start", id: "t0" },
  ];
  for (let i = 0; i < text.length; i += chunkSize) {
    parts.push({
      type: "text-delta",
      id: "t0",
      delta: text.slice(i, i + chunkSize),
    });
  }
  parts.push(
    { type: "text-end", id: "t0" },
    { type: "finish", finishReason: stopFinishReason, usage: zeroUsage }
  );
  const { stream } = await wrapStream({
    protocol: hermesProtocol(),
    doStream: vi.fn().mockResolvedValue({
      stream: new ReadableStream<LanguageModelV4StreamPart>({
        start(controller) {
          for (const part of parts) {
            controller.enqueue(part);
          }
          controller.close();
        },
      }),
    }),
    doGenerate: vi.fn(),
    params,
  });
  const out = await convertReadableStreamToArray(stream);
  return out
    .filter((part) => part.type === "tool-call")
    .map((part) => ({
      toolName: (part as { toolName: string }).toolName,
      input: JSON.parse((part as { input: string }).input),
    }));
}

async function expectParity(text: string, calls: Call[]) {
  expect(await generateCalls(text)).toEqual(calls);
  for (const chunkSize of [1, 4, text.length]) {
    expect(await streamCalls(text, chunkSize)).toEqual(calls);
  }
}

describe("hermes: generate and stream recover the same calls", () => {
  it("recovers a bare JSON call inside other text in both modes", async () => {
    await expectParity(BARE_JSON_IN_DSML, [
      { toolName: "list_orders", input: { customer_id: "C-1001" } },
    ]);
  });

  it("recovers a complete call whose </tool_call> is replaced by markup in both modes", async () => {
    await expectParity(SECOND_CALL_CLOSED_BY_DSML, [
      {
        toolName: "tool_search",
        input: { query: "convert currency USD to KRW exchange rate" },
      },
      {
        toolName: "tool_search",
        input: { query: "create calendar event title time duration" },
      },
    ]);
  });

  it("recovers neither an unknown tool nor truncated JSON", async () => {
    await expectParity(
      'Sure: {"name": "delete_everything", "arguments": {"confirm": true}} done',
      []
    );
    await expectParity(
      '<tool_call>\n{"name": "tool_search", "arguments": {"query": "cut',
      []
    );
  });

  it("keeps prose with braces streaming as text", async () => {
    const text = 'Use {name} or {"names": 1} in the template.';
    expect(await generateCalls(text)).toEqual([]);
    expect(await streamCalls(text, 3)).toEqual([]);
  });
});

describe("hermes parseGeneratedText: unclosed final call", () => {
  it("salvages a complete call followed only by markup, like the stream parser", () => {
    const out = hermesProtocol().parseGeneratedText({
      text: SECOND_CALL_CLOSED_BY_DSML,
      tools,
    });
    expect(out.filter((part) => part.type === "tool-call")).toHaveLength(2);
    expect(
      out
        .filter((part) => part.type === "text")
        .map((part) => (part as { text: string }).text)
        .join("")
    ).not.toContain("<tool_call>");
  });
});
