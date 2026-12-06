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
    expect(
      generated
        .filter((p) => p.type === "text")
        .map((p) => p.text)
        .join("")
    ).not.toContain("<tool_call>");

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
        expect(
          streamed
            .filter((p) => p.type === "text-delta")
            .map((p) => p.delta)
            .join("")
        ).not.toContain("<tool_call>");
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

  it("supports Unicode, astral, and colon XML names in XML fallback", () => {
    const unicodeTools: LanguageModelV4FunctionTool[] = [
      {
        type: "function",
        name: "도구",
        inputSchema: {
          type: "object",
          properties: {
            𐐀: { type: "string" },
            café: { type: "string" },
            "ns:key": { type: "string" },
          },
        },
      },
    ];
    const text =
      "<tool_call>도구<𐐀>astral</𐐀><café>latte</café><ns:key>v1</ns:key></tool_call>";
    const out = glm5Protocol().parseGeneratedText({
      text,
      tools: unicodeTools,
    });
    expect(normalizeContentToolCalls(out)).toEqual([
      {
        toolName: "도구",
        input: { 𐐀: "astral", café: "latte", "ns:key": "v1" },
      },
    ]);
  });

  it("recovers relaxed JS object values and resyncs subsequent parallel calls (live grok-3-mini)", async () => {
    const text =
      "<tool_call>create_ticket<arg_key>title</arg_key><arg_value>Fix <null> & crash</arg_value>" +
      "<arg_key>assignee</arg_key><arg_value>null</arg_value>" +
      "<arg_key>priority</arg_key><arg_value>null</arg_value>" +
      "<arg_key>tags</arg_key><arg_value>[]</arg_value>" +
      "<arg_key>meta</arg_key><arg_value>{draft:false, retries:0, extra:{}}</arg_value></tool_call>\n" +
      "<tool_call>get_weather<arg_key>city</arg_key><arg_value>Seoul</arg_value>" +
      "<arg_key>unit</arg_key><arg_value>celsius</arg_value></tool_call>\n" +
      "<tool_call>notify_user<arg_key>user</arg_key><arg_value>민석</arg_value>" +
      "<arg_key>note</arg_key><arg_value>null</arg_value></tool_call>";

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
      { toolName: "get_weather", input: { city: "Seoul", unit: "celsius" } },
      { toolName: "notify_user", input: { user: "민석", note: null } },
    ];
    expect(
      normalizeContentToolCalls(
        glm5Protocol().parseGeneratedText({ text, tools: ticketTools })
      )
    ).toEqual(expected);

    for (const chunkSize of [1, 7, text.length]) {
      const streamed = await runProtocolTextDeltaStream({
        protocol: glm5Protocol(),
        tools: ticketTools,
        chunks: splitChunks(text, chunkSize),
      });
      expect(normalizeStreamToolCalls(streamed), `chunk=${chunkSize}`).toEqual(
        expected
      );
    }

    // Even when call 1 still fails (invalid object syntax) with a mistyped
    // </arg_key> value close on an earlier field, calls 2 & 3 still resync.
    const invalidFirst =
      "<tool_call>create_ticket<arg_key>title</arg_key><arg_value>Fix</arg_key>" +
      "<arg_key>meta</arg_key><arg_value>{invalid}</arg_value></tool_call>\n" +
      "<tool_call>get_weather<arg_key>city</arg_key><arg_value>Seoul</arg_value>" +
      "<arg_key>unit</arg_key><arg_value>celsius</arg_value></tool_call>";
    const expectedResync = [
      { toolName: "get_weather", input: { city: "Seoul", unit: "celsius" } },
    ];
    expect(
      normalizeContentToolCalls(
        glm5Protocol().parseGeneratedText({
          text: invalidFirst,
          tools: ticketTools,
        })
      )
    ).toEqual(expectedResync);
    for (const chunkSize of [1, 7, invalidFirst.length]) {
      const streamed = await runProtocolTextDeltaStream({
        protocol: glm5Protocol(),
        tools: ticketTools,
        chunks: splitChunks(invalidFirst, chunkSize),
      });
      expect(
        normalizeStreamToolCalls(streamed),
        `resync chunk=${chunkSize}`
      ).toEqual(expectedResync);
    }
  });

  it("recovers simultaneous missing </arg_key> and </arg_value> before next declared <arg_key> (live sarvam-105b)", async () => {
    const writeTools: LanguageModelV4FunctionTool[] = [
      {
        type: "function",
        name: "write_code",
        inputSchema: {
          type: "object",
          properties: { path: { type: "string" }, code: { type: "string" } },
          required: ["path", "code"],
        },
      },
    ];
    const text =
      '\n<tool_call>write_code<arg_key>path<arg_value>src/check.js<arg_key>code<arg_value>function check(n) {\n  return n <= 10 && "<div class=\\"ok\\">a < b</div>";\n}</arg_value></tool_call>';
    const expected = [
      {
        toolName: "write_code",
        input: {
          path: "src/check.js",
          code: 'function check(n) {\n  return n <= 10 && "<div class=\\"ok\\">a < b</div>";\n}',
        },
      },
    ];
    expect(
      normalizeContentToolCalls(
        glm5Protocol().parseGeneratedText({ text, tools: writeTools })
      )
    ).toEqual(expected);
    for (const chunkSize of [1, 7, text.length]) {
      const onError = vi.fn();
      const streamed = await runProtocolTextDeltaStream({
        protocol: glm5Protocol(),
        tools: writeTools,
        chunks: splitChunks(text, chunkSize),
        options: { onError },
      });
      expect(normalizeStreamToolCalls(streamed), `chunk=${chunkSize}`).toEqual(
        expected
      );
      const call = streamed.find((p) => p.type === "tool-call");
      if (call?.type !== "tool-call") {
        throw new Error(`Expected tool-call (chunk=${chunkSize})`);
      }
      const deltas = streamed
        .filter(
          (p) => p.type === "tool-input-delta" && p.id === call.toolCallId
        )
        .map((p) => (p as { delta: string }).delta)
        .join("");
      expect(deltas, `deltas chunk=${chunkSize}`).toBe(call.input);
    }
  });
});
