import type { LanguageModelV4FunctionTool } from "@ai-sdk/provider";
import { convertReadableStreamToArray } from "@ai-sdk/provider-utils/test";
import { describe, expect, it } from "vitest";
import { qwen3CoderProtocol } from "../../../../core/protocols/qwen3coder/protocol";
import {
  createChunkedStream,
  pipeWithTransformer,
} from "../../../test-helpers";

// Malformed-but-recoverable shapes captured verbatim from live models
// (Qwen2.5-7B, GLM-4.7, Llama 3.1 8B) running under the Qwen3Coder prompt.

const writeFileTools: LanguageModelV4FunctionTool[] = [
  {
    type: "function" as const,
    name: "write_file",
    description: "Write a file.",
    inputSchema: {
      type: "object",
      properties: { path: { type: "string" }, content: { type: "string" } },
      required: ["path", "content"],
    },
  },
];

const sendMessageTools: LanguageModelV4FunctionTool[] = [
  {
    type: "function" as const,
    name: "send_message",
    description: "Send a chat message.",
    inputSchema: {
      type: "object",
      properties: { recipient: { type: "string" }, body: { type: "string" } },
      required: ["recipient", "body"],
    },
  },
];

// Qwen2.5-7B: parameters emitted as bare schema-property tags instead of
// <parameter=NAME> tags; container never closed.
const SCHEMA_PROPERTY_TAGS_OUTPUT = `<tool_call>
<function=write_file>
<path>
fizzbuzz.py
</path>
<content>
"""doc"""

def fizzbuzz(n):
    return str(n)
</content>
</function>`;

// GLM-4.7: call opener missing its leading '<'.
const MISSING_LT_OUTPUT = `<tool_call>function=send_message>
<parameter=recipient>
민석
</parameter>
<parameter=body>
안녕하세요! 오늘 회의는 3시입니다 🚀 <중요>
</parameter>
</function>`;

// GLM-4.7: bare tool name directly after <tool_call>, schema-property tags,
// closed with </NAME>.
const BARE_NAME_OUTPUT = `<tool_call>write_file
<path>fizzbuzz.py</path>
<content>"""doc"""

def fizzbuzz(n):
    return str(n)
</content>
</write_file>`;

// Llama 3.1 8B: tool name as element text with an immediate close, followed
// by nameless parameter tags.
const NAME_AS_TEXT_OUTPUT = `<tool_call>
<function>send_message</function>
<parameter>recipient</parameter>
민석
<parameter>body</parameter>
안녕하세요! 오늘 회의는 3시입니다 🚀 <중요>
</function>
</tool_call>`;

function toChunks(text: string, size: number): string[] {
  const chunks: string[] = [];
  for (let i = 0; i < text.length; i += size) {
    chunks.push(text.slice(i, i + size));
  }
  return chunks;
}

const cases = [
  {
    name: "schema-property parameter tags (Qwen2.5)",
    text: SCHEMA_PROPERTY_TAGS_OUTPUT,
    tools: writeFileTools,
    toolName: "write_file",
    expectInput: (input: Record<string, unknown>) => {
      expect(input.path).toBe("fizzbuzz.py");
      expect(input.content).toContain("def fizzbuzz(n):");
      expect(input.content).toContain('"""doc"""');
    },
  },
  {
    name: "call opener missing leading '<' (GLM-4.7)",
    text: MISSING_LT_OUTPUT,
    tools: sendMessageTools,
    toolName: "send_message",
    expectInput: (input: Record<string, unknown>) => {
      expect(input).toEqual({
        recipient: "민석",
        body: "안녕하세요! 오늘 회의는 3시입니다 🚀 <중요>",
      });
    },
  },
  {
    name: "bare tool name plus </NAME> close (GLM-4.7)",
    text: BARE_NAME_OUTPUT,
    tools: writeFileTools,
    toolName: "write_file",
    expectInput: (input: Record<string, unknown>) => {
      expect(input.path).toBe("fizzbuzz.py");
      expect(input.content).toContain("def fizzbuzz(n):");
    },
  },
  {
    name: "tool name as call-tag element text (Llama 3.1 8B)",
    text: NAME_AS_TEXT_OUTPUT,
    tools: sendMessageTools,
    toolName: "send_message",
    expectInput: (input: Record<string, unknown>) => {
      expect(input).toEqual({
        recipient: "민석",
        body: "안녕하세요! 오늘 회의는 3시입니다 🚀 <중요>",
      });
    },
  },
];

describe("qwen3CoderProtocol live-variant salvage", () => {
  for (const testCase of cases) {
    it(`recovers ${testCase.name} in parseGeneratedText`, () => {
      const p = qwen3CoderProtocol();
      const out = p.parseGeneratedText({
        text: testCase.text,
        tools: testCase.tools,
      });

      const call = out.find((part) => part.type === "tool-call");
      if (call?.type !== "tool-call") {
        throw new Error("Expected tool-call part");
      }
      expect(call.toolName).toBe(testCase.toolName);
      testCase.expectInput(JSON.parse(call.input));
    });

    for (const chunkSize of [1, 7]) {
      it(`recovers ${testCase.name} when streamed with chunk size ${chunkSize}`, async () => {
        const p = qwen3CoderProtocol();
        const out = await convertReadableStreamToArray(
          pipeWithTransformer(
            createChunkedStream(toChunks(testCase.text, chunkSize)),
            p.createStreamParser({ tools: testCase.tools })
          )
        );

        const call = out.find((part) => part.type === "tool-call");
        if (call?.type !== "tool-call") {
          throw new Error("Expected streamed tool-call part");
        }
        expect(call.toolName).toBe(testCase.toolName);
        testCase.expectInput(JSON.parse(call.input));

        const joinedDeltas = out
          .filter(
            (part) =>
              part.type === "tool-input-delta" && part.id === call.toolCallId
          )
          .map((part) => (part as { delta: string }).delta)
          .join("");
        expect(joinedDeltas).toBe(call.input);

        const leakedText = out
          .filter((part) => part.type === "text-delta")
          .map((part) => (part as { delta: string }).delta)
          .join("");
        expect(leakedText).not.toContain("<tool_call");
        expect(leakedText).not.toContain("<parameter");
      });
    }
  }

  it("streamed progress deltas never leak closing-tag fragments", async () => {
    const p = qwen3CoderProtocol();
    const text =
      "<tool_call>\n<function=write_file>\n<parameter=path>\n/src\n</parameter>\n</function>\n</tool_call>";
    const out = await convertReadableStreamToArray(
      pipeWithTransformer(
        createChunkedStream(toChunks(text, 1)),
        p.createStreamParser({ tools: writeFileTools })
      )
    );
    const call = out.find((part) => part.type === "tool-call");
    if (call?.type !== "tool-call") {
      throw new Error("Expected streamed tool-call part");
    }
    const joinedDeltas = out
      .filter(
        (part) =>
          part.type === "tool-input-delta" && part.id === call.toolCallId
      )
      .map((part) => (part as { delta: string }).delta)
      .join("");
    expect(joinedDeltas).toBe(call.input);
    expect(joinedDeltas).not.toContain("</parameter");
    expect(JSON.parse(call.input)).toEqual({ path: "/src" });
  });

  it("holds back a split surrogate pair from progress deltas", async () => {
    const p = qwen3CoderProtocol();
    const text =
      "<tool_call>\n<function=send_message>\n<parameter=recipient>\n민석\n</parameter>\n<parameter=body>\ngo 🚀 now\n</parameter>\n</function>\n</tool_call>";
    const out = await convertReadableStreamToArray(
      pipeWithTransformer(
        createChunkedStream(toChunks(text, 1)),
        p.createStreamParser({ tools: sendMessageTools })
      )
    );
    const call = out.find((part) => part.type === "tool-call");
    if (call?.type !== "tool-call") {
      throw new Error("Expected streamed tool-call part");
    }
    const joinedDeltas = out
      .filter(
        (part) =>
          part.type === "tool-input-delta" && part.id === call.toolCallId
      )
      .map((part) => (part as { delta: string }).delta)
      .join("");
    expect(joinedDeltas).toBe(call.input);
    expect(JSON.parse(call.input)).toEqual({
      recipient: "민석",
      body: "go 🚀 now",
    });
  });
});

describe("qwen3CoderProtocol value-element wrapper salvage", () => {
  it("unwraps a literal <value> element around parameters in generate and stream", async () => {
    const tools: LanguageModelV4FunctionTool[] = [
      {
        type: "function" as const,
        name: "set_alarm",
        description: "Set an alarm.",
        inputSchema: {
          type: "object",
          properties: {
            label: { type: "string" },
            volume: { type: "number" },
          },
          required: ["volume"],
        },
      },
    ];
    const p = qwen3CoderProtocol();
    const text =
      "<tool_call>\n<function=set_alarm>\n<parameter=label>\n<value>wake &amp; shine</value>\n</parameter>\n<parameter=volume>\n<value>0.8</value>\n</parameter>\n</function>\n</tool_call>";
    const out = p.parseGeneratedText({ text, tools });
    const call = out.find((part) => part.type === "tool-call");
    if (call?.type !== "tool-call") {
      throw new Error("Expected tool-call part");
    }
    expect(JSON.parse(call.input)).toEqual({
      label: "wake & shine",
      volume: 0.8,
    });

    for (const chunkSize of [1, 4, 16, 128]) {
      const streamed = await convertReadableStreamToArray(
        pipeWithTransformer(
          createChunkedStream(toChunks(text, chunkSize)),
          p.createStreamParser({ tools })
        )
      );
      const streamedCall = streamed.find((part) => part.type === "tool-call");
      if (streamedCall?.type !== "tool-call") {
        throw new Error("Expected streamed tool-call part");
      }
      const joinedDeltas = streamed
        .filter(
          (part) =>
            part.type === "tool-input-delta" &&
            part.id === streamedCall.toolCallId
        )
        .map((part) => (part as { delta: string }).delta)
        .join("");
      expect(joinedDeltas).toBe(streamedCall.input);
      expect(JSON.parse(streamedCall.input)).toEqual({
        label: "wake & shine",
        volume: 0.8,
      });
    }
  });
});

describe("qwen3CoderProtocol arg_key/arg_value live-variant salvage", () => {
  const writeCodeTools: LanguageModelV4FunctionTool[] = [
    {
      type: "function",
      name: "write_code",
      description: "Write JS code verbatim.",
      inputSchema: {
        type: "object",
        properties: {
          path: { type: "string" },
          code: { type: "string" },
        },
        required: ["path", "code"],
      },
    },
  ];

  // Live capture from laguna-xs-2.1 under qwen3coder / k-exaone-2 prompts.
  const ARG_KEY_VALUE_OUTPUT = `<tool_call>write_code<arg_key>path</arg_key><arg_value>src/check.js</arg_value><arg_key>code</arg_key><arg_value>function check(n) {
  for (let i = 0; i <= 10 && i < n; i++) {
    // Loop body
  }
  const escaped = s.replace(/&/g, "&amp;");
  const html = "<div class=\\"ok\\">a < b && c > d</div>";
}</arg_value></tool_call>`;

  it("recovers arg_key/arg_value pairs in generate and stream with exact delta parity", async () => {
    const p = qwen3CoderProtocol();
    const out = p.parseGeneratedText({
      text: ARG_KEY_VALUE_OUTPUT,
      tools: writeCodeTools,
    });
    const call = out.find((part) => part.type === "tool-call");
    if (call?.type !== "tool-call") {
      throw new Error("Expected tool-call part");
    }
    expect(call.toolName).toBe("write_code");
    const parsed = JSON.parse(call.input) as { path: string; code: string };
    expect(parsed.path).toBe("src/check.js");
    expect(parsed.code).toContain("for (let i = 0; i <= 10 && i < n; i++)");
    expect(parsed.code).toContain('s.replace(/&/g, "&amp;")');
    expect(parsed.code).toContain('<div class=\\"ok\\">a < b && c > d</div>');

    for (const chunkSize of [1, 7, 64]) {
      const streamed = await convertReadableStreamToArray(
        pipeWithTransformer(
          createChunkedStream(toChunks(ARG_KEY_VALUE_OUTPUT, chunkSize)),
          p.createStreamParser({ tools: writeCodeTools })
        )
      );
      const streamedCall = streamed.find((part) => part.type === "tool-call");
      if (streamedCall?.type !== "tool-call") {
        throw new Error(`Expected streamed tool-call (chunkSize=${chunkSize})`);
      }
      expect(streamedCall.toolName).toBe("write_code");
      expect(streamedCall.input).toBe(call.input);
      const joinedDeltas = streamed
        .filter(
          (part) =>
            part.type === "tool-input-delta" &&
            part.id === streamedCall.toolCallId
        )
        .map((part) => (part as { delta: string }).delta)
        .join("");
      expect(joinedDeltas).toBe(streamedCall.input);
    }
  });

  it("drops calls truncated inside arg_key/arg_value in both generate and stream", async () => {
    const p = qwen3CoderProtocol();
    for (const truncatedText of [
      "<tool_call>write_code<arg_key>path</arg_key><arg_value>src/check.js</arg_value><arg_key>co",
      "<tool_call>write_code<arg_key>path</arg_key><arg_value>src/check.js</arg_value><arg_key>code</arg_key>",
      "<tool_call>write_code<arg_key>path</arg_key><arg_value>src/check.js</arg_value><arg_key>code</arg_key><arg_value>function check(",
    ]) {
      const gen = p.parseGeneratedText({
        text: truncatedText,
        tools: writeCodeTools,
      });
      expect(gen.filter((part) => part.type === "tool-call")).toEqual([]);

      const streamed = await convertReadableStreamToArray(
        pipeWithTransformer(
          createChunkedStream(toChunks(truncatedText, 1)),
          p.createStreamParser({ tools: writeCodeTools })
        )
      );
      expect(streamed.filter((part) => part.type === "tool-call")).toEqual([]);
    }
  });

  it("keeps schema property named arg_key ahead of GLM arg_key/arg_value recovery", () => {
    const tools: LanguageModelV4FunctionTool[] = [
      {
        type: "function",
        name: "lookup",
        inputSchema: {
          type: "object",
          properties: {
            arg_key: { type: "string" },
          },
          required: ["arg_key"],
        },
      },
    ];
    const p = qwen3CoderProtocol();
    const out = p.parseGeneratedText({
      text: "<tool_call><function=lookup><arg_key>my_key</arg_key></function></tool_call>",
      tools,
    });
    const call = out.find((part) => part.type === "tool-call");
    if (call?.type !== "tool-call") {
      throw new Error("Expected tool-call part");
    }
    expect(JSON.parse(call.input)).toEqual({ arg_key: "my_key" });
  });

  it("promotes nameless single-mode <tool_call> prose mentioning <parameter=...> to multi-mode when <function=...> arrives (live k-exaone-v2.5)", async () => {
    const p = qwen3CoderProtocol();
    const text = [
      "<tool_call>. They said exact format: <parameter=path> value </parameter>.",
      "Let's construct:",
      "<function=write_code>",
      "<parameter=path>",
      "src/check.js",
      "</parameter>",
      "<parameter=code>",
      "function check(n) { return n; }",
      "</parameter>",
      "</function>",
    ].join("\n");

    const genCalls = p
      .parseGeneratedText({ text, tools: writeCodeTools })
      .filter((part) => part.type === "tool-call")
      .map((part) => ({
        toolName: part.toolName,
        input: JSON.parse(part.input),
      }));

    expect(genCalls).toEqual([
      {
        toolName: "write_code",
        input: {
          path: "src/check.js",
          code: "function check(n) { return n; }",
        },
      },
    ]);

    for (const chunkSize of [1, 7, text.length]) {
      const streamed = await convertReadableStreamToArray(
        pipeWithTransformer(
          createChunkedStream(toChunks(text, chunkSize)),
          p.createStreamParser({ tools: writeCodeTools })
        )
      );
      const streamedCalls = streamed
        .filter((part) => part.type === "tool-call")
        .map((part) => ({
          toolName: part.toolName,
          input: JSON.parse(part.input),
        }));
      expect(streamedCalls).toEqual(genCalls);

      const call = streamed.find((part) => part.type === "tool-call");
      if (call?.type !== "tool-call") {
        throw new Error(`Expected streamed tool-call (chunkSize=${chunkSize})`);
      }
      const joinedDeltas = streamed
        .filter(
          (part) =>
            part.type === "tool-input-delta" && part.id === call.toolCallId
        )
        .map((part) => (part as { delta: string }).delta)
        .join("");
      expect(joinedDeltas).toBe(call.input);
    }
  });

  it("recovers a stray trailing quote on an unquoted shorthand parameter tag (live claude-sonnet-4.6)", async () => {
    const p = qwen3CoderProtocol();
    const text = [
      "<tool_call>",
      "<function=write_code>",
      '<parameter=path">src/check.js</parameter>',
      "<parameter=code>function check(n) {",
      '  const html = "<div class=\\"ok\\">a < b</div>";',
      "  return html;",
      "}",
      "</parameter>",
      "</function>",
      "</tool_call>",
    ].join("\n");

    const genCalls = p
      .parseGeneratedText({ text, tools: writeCodeTools })
      .filter((part) => part.type === "tool-call")
      .map((part) => ({
        toolName: part.toolName,
        input: JSON.parse(part.input) as { path: string; code: string },
      }));

    expect(genCalls).toHaveLength(1);
    expect(genCalls[0]?.input.path).toBe("src/check.js");
    expect(genCalls[0]?.input.code).toContain("function check(n)");

    for (const chunkSize of [1, 7, text.length]) {
      const streamed = await convertReadableStreamToArray(
        pipeWithTransformer(
          createChunkedStream(toChunks(text, chunkSize)),
          p.createStreamParser({ tools: writeCodeTools })
        )
      );
      const streamedCall = streamed.find((part) => part.type === "tool-call");
      if (streamedCall?.type !== "tool-call") {
        throw new Error(`Expected streamed tool-call (chunkSize=${chunkSize})`);
      }
      expect(JSON.parse(streamedCall.input)).toEqual(genCalls[0]?.input);
      const joinedDeltas = streamed
        .filter(
          (part) =>
            part.type === "tool-input-delta" &&
            part.id === streamedCall.toolCallId
        )
        .map((part) => (part as { delta: string }).delta)
        .join("");
      expect(joinedDeltas).toBe(streamedCall.input);
    }
  });

  it("preserves bare shorthand values containing '=' or terminal quotes when no schema alias strips them", () => {
    const p = qwen3CoderProtocol();
    const customTools: LanguageModelV4FunctionTool[] = [
      {
        type: "function",
        name: "emit",
        inputSchema: {
          type: "object",
          properties: {
            'a="b': { type: "string" },
            'raw"': { type: "string" },
          },
          additionalProperties: true,
        },
      },
    ];
    const text =
      '<tool_call><function=emit><parameter=a="b>ok1</parameter><parameter=raw">ok2</parameter><parameter=extra">ok3</parameter></function></tool_call>';
    const calls = p
      .parseGeneratedText({ text, tools: customTools })
      .filter((part) => part.type === "tool-call")
      .map((part) => JSON.parse(part.input));
    expect(calls).toEqual([{ 'a="b': "ok1", 'raw"': "ok2", 'extra"': "ok3" }]);
  });

  it("recovers non-ASCII and astral <arg_key>/<arg_value> parameter names in generate and stream", async () => {
    const p = qwen3CoderProtocol();
    const unicodeTools: LanguageModelV4FunctionTool[] = [
      {
        type: "function",
        name: "search",
        inputSchema: {
          type: "object",
          properties: {
            도구: { type: "string" },
            𐐀: { type: "string" },
            "ns:key": { type: "string" },
          },
        },
      },
    ];
    const text =
      "<tool_call><function=search><arg_key>도구</arg_key><arg_value>검색</arg_value><arg_key>𐐀</arg_key><arg_value>astral</arg_value><arg_key>ns:key</arg_key><arg_value>v1</arg_value></function></tool_call>";
    const expected = [{ 도구: "검색", 𐐀: "astral", "ns:key": "v1" }];
    const calls = p
      .parseGeneratedText({ text, tools: unicodeTools })
      .filter((part) => part.type === "tool-call")
      .map((part) => JSON.parse(part.input));
    expect(calls).toEqual(expected);

    for (const chunkSize of [1, 7, text.length]) {
      const streamed = await convertReadableStreamToArray(
        pipeWithTransformer(
          createChunkedStream(toChunks(text, chunkSize)),
          p.createStreamParser({ tools: unicodeTools })
        )
      );
      const streamedCalls = streamed
        .filter((part) => part.type === "tool-call")
        .map((part) => JSON.parse(part.input));
      expect(streamedCalls, `chunkSize=${chunkSize}`).toEqual(expected);
    }
  });

  it("recovers consecutive <tool_call>function=NAME> calls missing </tool_call> (live glm-5.3)", async () => {
    const p = qwen3CoderProtocol();
    const multiTools: LanguageModelV4FunctionTool[] = [
      {
        type: "function",
        name: "get_weather",
        inputSchema: {
          type: "object",
          properties: { city: { type: "string" }, unit: { type: "string" } },
          required: ["city", "unit"],
        },
      },
      {
        type: "function",
        name: "notify_user",
        inputSchema: {
          type: "object",
          properties: {
            user: { type: "string" },
            note: { type: ["string", "null"] },
          },
          required: ["user", "note"],
        },
      },
    ];
    const text = [
      "<tool_call>function=get_weather>",
      "<parameter=city>",
      "Seoul",
      "</parameter>",
      "<parameter=unit>",
      "celsius",
      "</parameter>",
      "</function>",
      "<tool_call>function=notify_user>",
      "<parameter=user>",
      "민석",
      "</parameter>",
      "<parameter=note>",
      "null",
      "</parameter>",
      "</function>",
      "</function>",
    ].join("\n");
    const expected = [
      { toolName: "get_weather", input: { city: "Seoul", unit: "celsius" } },
      { toolName: "notify_user", input: { user: "민석", note: null } },
    ];
    const genCalls = p
      .parseGeneratedText({ text, tools: multiTools })
      .filter((part) => part.type === "tool-call")
      .map((part) => ({
        toolName: part.toolName,
        input: JSON.parse(part.input),
      }));
    expect(genCalls).toEqual(expected);

    for (const chunkSize of [1, 7, text.length]) {
      const streamed = await convertReadableStreamToArray(
        pipeWithTransformer(
          createChunkedStream(toChunks(text, chunkSize)),
          p.createStreamParser({ tools: multiTools })
        )
      );
      const streamedCalls = streamed
        .filter((part) => part.type === "tool-call")
        .map((part) => ({
          toolName: part.toolName,
          input: JSON.parse(part.input),
        }));
      expect(streamedCalls, `chunkSize=${chunkSize}`).toEqual(expected);
    }
  });

  it("respects `not: { type: 'array' }` and open `additionalProperties: true` for duplicate parameters", () => {
    const p = qwen3CoderProtocol();
    const schemaTools: LanguageModelV4FunctionTool[] = [
      {
        type: "function",
        name: "cfg",
        inputSchema: {
          type: "object",
          properties: {
            scalar: { not: { type: "array" } },
          },
          additionalProperties: true,
        },
      },
    ];
    const text =
      "<tool_call><function=cfg><parameter=scalar>a</parameter><parameter=scalar>b</parameter><parameter=extra>1</parameter><parameter=extra>2</parameter></function></tool_call>";
    const calls = p
      .parseGeneratedText({ text, tools: schemaTools })
      .filter((part) => part.type === "tool-call")
      .map((part) => JSON.parse(part.input));
    expect(calls).toEqual([{ scalar: "b", extra: ["1", "2"] }]);
  });

  it("roundtrips literal <arg_key>/<arg_value> inside a formatted parameter value", () => {
    const p = qwen3CoderProtocol();
    const original = {
      path: "src/example.xml",
      code: "<arg_key>path</arg_key><arg_value>fake</arg_value>",
    };
    const formatted = p.formatToolCall({
      type: "tool-call",
      toolCallId: "rt-1",
      toolName: "write_code",
      input: JSON.stringify(original),
    });
    const reparsed = p
      .parseGeneratedText({ text: formatted, tools: writeCodeTools })
      .find((part) => part.type === "tool-call");
    if (reparsed?.type !== "tool-call") {
      throw new Error("Expected roundtripped tool-call");
    }
    expect(JSON.parse(reparsed.input)).toEqual(original);
  });
});
