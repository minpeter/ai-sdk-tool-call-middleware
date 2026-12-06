import type { LanguageModelV4FunctionTool } from "@ai-sdk/provider";
import { convertReadableStreamToArray } from "@ai-sdk/provider-utils/test";
import { describe, expect, it, vi } from "vitest";
import type { ParserOptions } from "../../../../core/protocols/protocol-interface";
import { yamlXmlProtocol } from "../../../../core/protocols/yaml-xml/protocol";
import {
  createChunkedStream,
  pipeWithTransformer,
} from "../../../test-helpers";

const tools: LanguageModelV4FunctionTool[] = [
  {
    type: "function",
    name: "write_file",
    inputSchema: {
      type: "object",
      properties: { path: { type: "string" }, content: { type: "string" } },
      required: ["path", "content"],
    },
  },
  {
    type: "function",
    name: "write",
    inputSchema: {
      type: "object",
      properties: { path: { type: "string" }, content: { type: "string" } },
    },
  },
  {
    type: "function",
    name: "get_weather",
    inputSchema: {
      type: "object",
      properties: { location: { type: "string" }, unit: { type: "string" } },
    },
  },
];

interface Run {
  calls: { toolName: string; input: unknown }[];
  dropReasons: unknown[];
  text: string;
}

function generate(text: string): Run {
  const onError = vi.fn();
  const out = yamlXmlProtocol().parseGeneratedText({
    text,
    tools,
    options: { onError },
  });
  return {
    calls: out
      .filter((part) => part.type === "tool-call")
      .map((part) => ({
        toolName: (part as { toolName: string }).toolName,
        input: JSON.parse((part as { input: string }).input),
      })),
    dropReasons: onError.mock.calls.map(([, meta]) => meta?.dropReason),
    text: out
      .filter((part) => part.type === "text")
      .map((part) => (part as { text: string }).text)
      .join(""),
  };
}

async function stream(
  chunks: string | string[],
  options: ParserOptions = {}
): Promise<Run> {
  const onError = vi.fn();
  const out = await convertReadableStreamToArray(
    pipeWithTransformer(
      createChunkedStream(chunks),
      yamlXmlProtocol().createStreamParser({
        tools,
        options: { ...options, onError },
      })
    )
  );
  return {
    calls: out
      .filter((part) => part.type === "tool-call")
      .map((part) => ({
        toolName: (part as { toolName: string }).toolName,
        input: JSON.parse((part as { input: string }).input),
      })),
    dropReasons: onError.mock.calls.map(([, meta]) => meta?.dropReason),
    text: out
      .filter((part) => part.type === "text-delta")
      .map((part) => (part as { delta: string }).delta)
      .join(""),
  };
}

/** Generate and stream (one character at a time, and whole) agree. */
async function expectSameCalls(text: string, calls: Run["calls"]) {
  const generated = generate(text);
  expect(generated.calls).toEqual(calls);
  for (const chunks of [text, [text]]) {
    expect((await stream(chunks)).calls).toEqual(calls);
  }
  return generated;
}

describe("yaml-xml truncation at the end of the output", () => {
  it("emits no call when the output ends inside a block scalar", async () => {
    const text =
      "<write_file>\npath: /tmp/a.txt\ncontent: |\n  line 1\n  line 2\n  li";
    const generated = await expectSameCalls(text, []);
    // Generate returns the raw text; stream hides it unless asked for it.
    expect(generated.text).toBe(text);
    expect(generated.dropReasons).toContain("unfinished-tool-call");
    const streamed = await stream(text);
    expect(streamed.text).toBe("");
    expect(streamed.dropReasons).toContain("unfinished-tool-call");
    const withRaw = await stream(text, {
      emitRawToolCallTextOnError: true,
    });
    expect(withRaw.calls).toEqual([]);
    expect(withRaw.text).toContain("<write_file>");
  });

  it("emits no call when the last value has no line break after it", async () => {
    await expectSameCalls("<get_weather>\nlocation: Seo", []);
    await expectSameCalls("<get_weather>\nlocation: Seoul\nunit: cel", []);
  });

  it("emits no call for a `<write>` never closed before DSML markup", async () => {
    // Live output: generate returned 0 calls, stream 1 call with garbage.
    await expectSameCalls(
      "\n\n<write>\npath: src/markdown.js</｜DSML｜ parameter>\n</｜DSML｜ invoke>\n",
      []
    );
  });

  it("emits no call inside an open block, quoted or flow scalar", async () => {
    await expectSameCalls("<write>\npath: a\ncontent: |\n  done\n", []);
    await expectSameCalls('<write>\npath: "a\n', []);
    await expectSameCalls("<write>\npath: [a,\n", []);
    await expectSameCalls("<write>\npath:\n", []);
  });

  it("emits the call when only the closing tag is missing", async () => {
    await expectSameCalls("<get_weather>\nlocation: Busan\nunit: celsius\n", [
      {
        toolName: "get_weather",
        input: { location: "Busan", unit: "celsius" },
      },
    ]);
    await expectSameCalls("<get_weather>\nlocation: Seoul\n</get_wea", [
      { toolName: "get_weather", input: { location: "Seoul" } },
    ]);
  });

  it("ends an unclosed call where the next call starts", async () => {
    await expectSameCalls(
      "<write>\npath: a\n<get_weather>\nlocation: x\n</get_weather>",
      [
        { toolName: "write", input: { path: "a" } },
        { toolName: "get_weather", input: { location: "x" } },
      ]
    );
    await expectSameCalls(
      "<write>\npath: a\ncontent: |\n  x\n<get_weather>\nlocation: y\n</get_weather>",
      [{ toolName: "get_weather", input: { location: "y" } }]
    );
    await expectSameCalls(
      "I'll call <get_weather> now.\n<get_weather>\nlocation: z\n</get_weather>",
      [{ toolName: "get_weather", input: { location: "z" } }]
    );
  });

  it("still salvages a foreign JSON block that mentions a tool tag", async () => {
    await expectSameCalls(
      '<tool_call>\n{"name":"write","arguments":{"path":"n.txt","content":"literal <write> text"}}\n</tool_call>',
      [
        {
          toolName: "write",
          input: { path: "n.txt", content: "literal <write> text" },
        },
      ]
    );
  });
});
