import type { LanguageModelV4FunctionTool } from "@ai-sdk/provider";
import { describe, expect, it, vi } from "vitest";
import { glm5Protocol } from "../../../core/protocols/glm5/protocol";
import type { ParserOptions } from "../../../core/protocols/protocol-interface";
import {
  extractTextDeltas,
  runProtocolTextDeltaStream,
} from "../cross-protocol/tool-input/streaming-events.shared";
import { normalizeContentToolCalls, normalizeStreamToolCalls } from "./shared";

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
    name: "set_flags",
    inputSchema: {
      type: "object",
      properties: {
        count: { type: "integer" },
        enabled: { type: "boolean" },
        tags: { type: "array", items: { type: "string" } },
      },
    },
  },
];

const WRITE =
  "<tool_call>write_file<arg_key>path</arg_key><arg_value>/tmp/a.txt</arg_value><arg_key>content</arg_key>";

async function both(text: string, options: ParserOptions = {}) {
  const generatedOnError = vi.fn();
  const generatedParts = glm5Protocol().parseGeneratedText({
    text,
    tools,
    options: { ...options, onError: generatedOnError },
  });
  const streams: {
    calls: ReturnType<typeof normalizeStreamToolCalls>;
    dropReasons: unknown[];
    text: string;
  }[] = [];
  for (const chunks of [text.split(""), [text]]) {
    const onError = vi.fn();
    const parts = await runProtocolTextDeltaStream({
      protocol: glm5Protocol(),
      tools,
      chunks,
      options: { ...options, onError },
    });
    streams.push({
      calls: normalizeStreamToolCalls(parts),
      dropReasons: onError.mock.calls.map(([, meta]) => meta?.dropReason),
      text: extractTextDeltas(parts),
    });
  }
  return {
    generated: {
      calls: normalizeContentToolCalls(generatedParts),
      dropReasons: generatedOnError.mock.calls.map(
        ([, meta]) => meta?.dropReason
      ),
      text: generatedParts
        .filter((part) => part.type === "text")
        .map((part) => (part as { text: string }).text)
        .join(""),
    },
    streams,
  };
}

async function expectSameCalls(text: string, calls: unknown[]) {
  const result = await both(text);
  expect(result.generated.calls).toEqual(calls);
  for (const streamed of result.streams) {
    expect(streamed.calls).toEqual(calls);
  }
  return result;
}

describe("glm5 truncation at the end of the output", () => {
  it("emits no call when the output ends inside an <arg_value>", async () => {
    const text = `${WRITE}<arg_value>line 1\nline 2\nli`;
    const result = await expectSameCalls(text, []);
    expect(result.generated.dropReasons).toContain("unfinished-tool-call");
    expect(result.generated.text).toBe("");
    for (const streamed of result.streams) {
      expect(streamed.dropReasons).toContain("unfinished-tool-call");
      expect(streamed.text).toBe("");
    }

    const withRaw = await both(text, { emitRawToolCallTextOnError: true });
    expect(withRaw.generated.calls).toEqual([]);
    expect(withRaw.generated.text).toBe(text);
    for (const streamed of withRaw.streams) {
      expect(streamed.calls).toEqual([]);
      expect(streamed.text).toBe(text);
    }
  });

  it("emits no call when the cut falls inside a value's closing tag or a stray close", async () => {
    await expectSameCalls(`${WRITE}<arg_value>done</arg_val`, []);
    await expectSameCalls(`${WRITE}<arg_value>done</arg_key>`, []);
    await expectSameCalls(`${WRITE}<arg_value>a </arg_value> b`, []);
  });

  it("emits the call when only </tool_call> is missing", async () => {
    const expected = [
      {
        toolName: "write_file",
        input: { path: "/tmp/a.txt", content: "done" },
      },
    ];
    await expectSameCalls(`${WRITE}<arg_value>done</arg_value>`, expected);
    await expectSameCalls(`${WRITE}<arg_value>done</arg_value>\n`, expected);
    await expectSameCalls(
      `${WRITE}<arg_value>done</arg_value></tool_ca`,
      expected
    );
  });

  it("emits the call when a cut </tool_call> has the blanks a full one allows", async () => {
    const expected = [
      {
        toolName: "write_file",
        input: { path: "/tmp/a.txt", content: "done" },
      },
    ];
    for (const cut of [
      "</tool_call ",
      "</tool_call\n",
      "</ tool_call",
      "</ tool_ca",
      "< /tool_call",
      "< ",
    ]) {
      await expectSameCalls(
        `${WRITE}<arg_value>done</arg_value>${cut}`,
        expected
      );
    }
    // Not the start of `</tool_call>`: the call is still cut.
    await expectSameCalls(`${WRITE}<arg_value>done</arg_value></tool `, []);
  });

  it("reports a cut value that does not parse as unfinished, not malformed", async () => {
    for (const value of ["tr", '["a", "b', "12</arg_value> more"]) {
      const key = value.startsWith("[")
        ? "tags"
        : value === "tr"
          ? "enabled"
          : "count";
      const result = await expectSameCalls(
        `<tool_call>set_flags<arg_key>${key}</arg_key><arg_value>${value}`,
        []
      );
      expect(result.generated.dropReasons).toEqual(["unfinished-tool-call"]);
      for (const streamed of result.streams) {
        expect(streamed.dropReasons).toEqual(["unfinished-tool-call"]);
      }
    }
    // An unknown tool is still malformed.
    const unknown = await expectSameCalls(
      "<tool_call>missing_tool<arg_key>a</arg_key><arg_value>b",
      []
    );
    expect(unknown.generated.dropReasons).toEqual(["malformed-glm5-tool-call"]);
  });

  it("keeps earlier closed calls and drops only the cut one", async () => {
    const closed = `${WRITE}<arg_value>first</arg_value></tool_call>`;
    await expectSameCalls(`${closed}\n${WRITE}<arg_value>sec`, [
      {
        toolName: "write_file",
        input: { path: "/tmp/a.txt", content: "first" },
      },
    ]);
  });

  it("still recovers a closed call whose last </arg_value> is missing", async () => {
    await expectSameCalls(`${WRITE}<arg_value>done</tool_call>`, [
      {
        toolName: "write_file",
        input: { path: "/tmp/a.txt", content: "done" },
      },
    ]);
  });
});
