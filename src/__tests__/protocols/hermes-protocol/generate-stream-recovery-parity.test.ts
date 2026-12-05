import type {
  LanguageModelV4Content,
  LanguageModelV4FunctionTool,
  LanguageModelV4StreamPart,
} from "@ai-sdk/provider";
import { convertReadableStreamToArray } from "@ai-sdk/provider-utils/test";
import { describe, expect, it, vi } from "vitest";
import { containsTagOutsideRjsonStrings } from "../../../core/protocols/hermes/json-nesting-guard";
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

interface Output {
  calls: Call[];
  text: string;
}

function collect(
  parts: readonly (LanguageModelV4Content | LanguageModelV4StreamPart)[]
): Output {
  const calls: Call[] = [];
  let text = "";
  for (const part of parts) {
    if (part.type === "tool-call") {
      calls.push({ toolName: part.toolName, input: JSON.parse(part.input) });
    } else if (part.type === "text") {
      text += part.text;
    } else if (part.type === "text-delta") {
      text += part.delta;
    }
  }
  return { calls, text };
}

async function generateOutput(text: string): Promise<Output> {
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
  return collect(result.content);
}

async function streamOutput(text: string, chunkSize: number): Promise<Output> {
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
  return collect(await convertReadableStreamToArray(stream));
}

/**
 * Same calls in both modes. Text is compared too: `streamText` differs from
 * `generateText` only where the stream withholds a failed call's raw text
 * (`emitRawToolCallTextOnError` is off by default).
 */
async function expectParity(
  text: string,
  calls: Call[],
  visible: { generateText: string; streamText?: string }
) {
  expect(await generateOutput(text)).toEqual({
    calls,
    text: visible.generateText,
  });
  for (const chunkSize of [1, 4, text.length]) {
    expect(await streamOutput(text, chunkSize)).toEqual({
      calls,
      text: visible.streamText ?? visible.generateText,
    });
  }
}

describe("hermes: generate and stream recover the same calls", () => {
  it("recovers a bare JSON call inside other text in both modes", async () => {
    await expectParity(
      BARE_JSON_IN_DSML,
      [{ toolName: "list_orders", input: { customer_id: "C-1001" } }],
      {
        generateText:
          '\n\n<｜DSML｜ calls>\n<｜DSML｜ invoke name="tool_call">\n</｜DSML｜ parameter>\n</｜DSML｜ invoke>\n</｜DSML｜ calls>',
      }
    );
  });

  it("recovers a bare JSON call with long whitespace in its head in both modes", async () => {
    const blanks = " ".repeat(40);
    await expectParity(
      `Sure: {${blanks}"name": "list_orders", "arguments": {"customer_id": "C-1"}} done`,
      [{ toolName: "list_orders", input: { customer_id: "C-1" } }],
      { generateText: "Sure:  done", streamText: "Sure:  done" }
    );
  });

  it("recovers a complete call whose </tool_call> is replaced by markup in both modes", async () => {
    await expectParity(
      SECOND_CALL_CLOSED_BY_DSML,
      [
        {
          toolName: "tool_search",
          input: { query: "convert currency USD to KRW exchange rate" },
        },
        {
          toolName: "tool_search",
          input: { query: "create calendar event title time duration" },
        },
      ],
      // The markup left after the unclosed call is dropped with it. Generate
      // drops whitespace-only text between calls; the stream passes it on.
      { generateText: "", streamText: "\n" }
    );
  });

  it("resolves an unclosed final call whose value contains a literal <tool_call>", async () => {
    // Over the 10,000-character salvage cap, so only the resolver recovers it.
    const query = `see <tool_call> ${"x".repeat(10_500)}`;
    await expectParity(
      `<tool_call>\n${JSON.stringify({ name: "tool_search", arguments: { query } })}`,
      [{ toolName: "tool_search", input: { query } }],
      { generateText: "" }
    );
  });

  it("resolves an unclosed final call with a literal <tool_call> in an RJSON single-quoted value or comment", async () => {
    // Over the 10,000-character salvage cap, so only the resolver recovers
    // them. RJSON reads `'…'` strings and comments, which the separator
    // check must skip like `"…"` strings.
    const long = "x".repeat(10_500);
    const query = `see <tool_call> ${long}`;
    await expectParity(
      `<tool_call>\n{"name": "tool_search", "arguments": {"query": '${query}'}}`,
      [{ toolName: "tool_search", input: { query } }],
      { generateText: "" }
    );
    for (const comment of [
      `// <tool_call> ${long}\n`,
      `/* <tool_call> ${long} */`,
    ]) {
      await expectParity(
        `<tool_call>\n{"name": "tool_search", ${comment} "arguments": {"query": "q"}}`,
        [{ toolName: "tool_search", input: { query: "q" } }],
        { generateText: "" }
      );
    }
  });

  it("recovers a run of calls whose final </tool_call> was cut off", async () => {
    await expectParity(
      '<tool_call>\n{"name": "tool_search", "arguments": {"query": "one"}}\n<tool_call>\n{"name": "tool_search", "arguments": {"query": "two"}}\n</tool_',
      [
        { toolName: "tool_search", input: { query: "one" } },
        { toolName: "tool_search", input: { query: "two" } },
      ],
      { generateText: "" }
    );
  });

  it("keeps an unknown tool's JSON as text in both modes", async () => {
    const text =
      'Sure: {"name": "delete_everything", "arguments": {"confirm": true}} done';
    await expectParity(text, [], { generateText: text });
  });

  it("keeps truncated JSON as text, which the stream withholds by default", async () => {
    const text =
      '<tool_call>\n{"name": "tool_search", "arguments": {"query": "cut';
    await expectParity(text, [], { generateText: text, streamText: "" });
  });

  it("keeps prose with braces as text in both modes", async () => {
    const text = 'Use {name} or {"names": 1} in the template.';
    await expectParity(text, [], { generateText: text });
  });

  it("recovers unclosed calls with </tool_call> in strings/comments, arrays, and leading comments in both modes", async () => {
    await expectParity(
      '<tool_call>{"name":"tool_search","arguments":{"query":"</tool_call>"}}',
      [{ toolName: "tool_search", input: { query: "</tool_call>" } }],
      { generateText: "" }
    );
    await expectParity(
      '<tool_call>{"name":"tool_search","arguments":{"query":"</tool_call>"}}<tool_call>{"name":"tool_search","arguments":{"query":"two"}}',
      [
        { toolName: "tool_search", input: { query: "</tool_call>" } },
        { toolName: "tool_search", input: { query: "two" } },
      ],
      { generateText: "" }
    );
    await expectParity(
      '<tool_call>{"name":"tool_search", /* </tool_call> */ "arguments":{"query":"ok"}}',
      [{ toolName: "tool_search", input: { query: "ok" } }],
      { generateText: "" }
    );
    await expectParity(
      '<tool_call>[{"name":"tool_search","arguments":{"query":"a"}},{"name":"tool_search","arguments":{"query":"b"}}]',
      [
        { toolName: "tool_search", input: { query: "a" } },
        { toolName: "tool_search", input: { query: "b" } },
      ],
      { generateText: "" }
    );
    await expectParity(
      '<tool_call>// note\n{"name":"tool_search","arguments":{"query":"ok"}}',
      [{ toolName: "tool_search", input: { query: "ok" } }],
      { generateText: "" }
    );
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

describe("hermes containsTagOutsideRjsonStrings", () => {
  const tag = "<tool_call>";
  const call = (args: string) =>
    `{"name": "tool_search", "arguments": ${args}}`;

  it("skips the tag inside RJSON strings and comments of the value", () => {
    for (const body of [
      call('{"query": "a <tool_call> b"}'),
      call("{'query': 'a <tool_call> b'}"),
      call("{\"query\": ['x', 'a <tool_call> b']}"),
      call('{"query": "q" // a <tool_call> b\n}'),
      call('{"query": "q" /* a <tool_call> b */}'),
      // A value cut inside a `"…"` string: the rest is argument text.
      call('{"query": "a <tool_call> b'),
    ]) {
      expect(containsTagOutsideRjsonStrings(body, tag)).toBe(false);
    }
  });

  it("finds the tag between calls, even after an apostrophe in prose", () => {
    // The quote repair reads the last body as one call whose value swallows
    // the second, so an apostrophe outside the value must not hide the tag.
    for (const body of [
      `${call('{"query": "a"}')}<tool_call>${call('{"query": "b"}')}`,
      `${call('{"query": "a"}')}\nI'll search again\n<tool_call>\n${call('{"query": "b"}')}`,
      // An apostrophe inside a word is not an RJSON string.
      `${call('{"query": don\'t}')} <tool_call>${call('{"query": "b"}')}`,
      // Comments end only where the RJSON lexer ends them.
      `${call('{"query": "q" // no line break <tool_call>')}`,
      `${call('{"query": "q" /* never closed <tool_call>')}`,
    ]) {
      expect(containsTagOutsideRjsonStrings(body, tag)).toBe(true);
    }
  });
});
