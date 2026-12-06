import type {
  LanguageModelV4FunctionTool,
  LanguageModelV4StreamPart,
} from "@ai-sdk/provider";
import { describe, expect, it, vi } from "vitest";
import { kExaone2Protocol } from "../../../../core/protocols/k-exaone/k-exaone-2-protocol";
import { qwen3CoderProtocol } from "../../../../core/protocols/qwen3coder/protocol";
import {
  createQwen3CoderParamValueKindOf,
  hasPendingStrictRenameCandidate,
} from "../../../../core/protocols/qwen3coder/value-decoding";
import { generateOutput, streamOutput } from "../parity.shared";

// Live runs: some models XML-escape code in parameter values, others write
// it raw. A string value is decoded only when it holds an entity and no
// bare `<` or `&` (decodeIfFullyXmlEscaped); JSON text and CDATA content
// stay as written.

const tools: LanguageModelV4FunctionTool[] = [
  {
    type: "function",
    name: "run",
    inputSchema: {
      type: "object",
      properties: {
        code: { type: "string" },
        note: { type: "string" },
        edits: {
          type: "array",
          items: {
            type: "object",
            properties: { oldText: { type: "string" } },
          },
        },
        options: { type: "object" },
      },
    },
  },
  {
    type: "function",
    name: "loose",
    inputSchema: { type: "object" },
  },
];

const protocols = [
  ["qwen3coder", qwen3CoderProtocol()],
  ["k-exaone-2", kExaone2Protocol()],
] as const;

const call = (params: Record<string, string>, toolName = "run") =>
  `<tool_call>\n<function=${toolName}>\n${Object.entries(params)
    .map(([name, value]) => `<parameter=${name}>\n${value}\n</parameter>\n`)
    .join("")}</function>\n</tool_call>`;

const ESCAPED_LOOP = "for (let i = 1; i &lt;= 10; i++) {}";
const DECODED_LOOP = "for (let i = 1; i <= 10; i++) {}";

/** Every chunk size from 1 to 40, plus one larger than the text. */
const CHUNK_SIZES = [...Array.from({ length: 40 }, (_, i) => i + 1), 512];

function joinedDeltas(parts: LanguageModelV4StreamPart[]): string {
  return parts
    .flatMap((part) => (part.type === "tool-input-delta" ? [part.delta] : []))
    .join("");
}

function finalInput(parts: LanguageModelV4StreamPart[]): string | undefined {
  const toolCall = parts.find((part) => part.type === "tool-call");
  return toolCall?.type === "tool-call" ? toolCall.input : undefined;
}

async function expectBothModes(
  protocol: (typeof protocols)[number][1],
  text: string,
  input: Record<string, unknown>,
  options: {
    chunkSizes?: readonly number[];
    toolName?: string;
    /**
     * Progress for array and object parameters shows their partial JSON
     * text as a string, which the final input does not start with (true
     * before value decoding too), so calls with them skip this check.
     */
    deltasJoinToInput?: boolean;
  } = {}
): Promise<void> {
  const want = {
    calls: [{ toolName: options.toolName ?? "run", input }],
    text: "",
  };
  expect(generateOutput(protocol, text, tools)).toEqual(want);
  for (const size of options.chunkSizes ?? CHUNK_SIZES) {
    const onError = vi.fn();
    const streamed = await streamOutput(protocol, text, tools, size, {
      onError,
    });
    expect({ calls: streamed.calls, text: streamed.text }).toEqual(want);
    if (options.deltasJoinToInput !== false) {
      // Progress never shows text the final value does not start with.
      expect(onError).not.toHaveBeenCalled();
      expect(joinedDeltas(streamed.parts)).toBe(finalInput(streamed.parts));
    }
  }
}

describe.each(protocols)("%s fully escaped values", (_name, protocol) => {
  it("decodes XML-escaped code in both modes, deltas joining to the input", async () => {
    await expectBothModes(protocol, call({ code: ESCAPED_LOOP }), {
      code: DECODED_LOOP,
    });
  }, 20_000);

  it("holds back the text from the first entity until the value is decided", async () => {
    const streamed = await streamOutput(
      protocol,
      call({ code: ESCAPED_LOOP }),
      tools,
      1
    );
    const deltas = streamed.parts.flatMap((part) =>
      part.type === "tool-input-delta" ? [part.delta] : []
    );
    const emitted = deltas.map((_, i) => deltas.slice(0, i + 1).join(""));
    const undecided = emitted.indexOf('{"code":"for (let i = 1; i');
    expect(undecided).not.toBe(-1);
    expect(deltas[undecided + 1]).toBe(" <= 10; i++) {}");
  });

  it("decodes a value after the layout newlines, keeping its indentation", async () => {
    const escaped = "  if (a &amp;&amp; b) {\n    return a &gt; b;\n  }\n";
    await expectBothModes(
      protocol,
      call({ code: escaped }),
      { code: "  if (a && b) {\n    return a > b;\n  }\n" },
      { chunkSizes: [1, 7, 64] }
    );
  });

  it.each([
    ['text.replace(/&/g, "&amp;")', "a bare `&`"],
    ['text.replace(/</g, "&lt;")', "a bare `<`"],
    ["if (a && b) { x = '&amp;'; }", "`&&`"],
    ["AT&T &amp; co", "an `&` that starts no entity"],
  ])("keeps raw code %j (%s) as written in both modes", async (code) => {
    // The note is decoded in the same call, so the rule is in effect.
    await expectBothModes(
      protocol,
      call({ code, note: "x &lt; y" }),
      { code, note: "x < y" },
      { chunkSizes: [1, 3, 64] }
    );
  });

  it("keeps JSON parameters raw, so `&quot;` inside their strings parses", async () => {
    const edits = [{ oldText: 'say &quot;hi&quot; &amp; "bye"' }];
    const options = { quote: "&quot;", amp: "&amp;" };
    await expectBothModes(
      protocol,
      call({
        code: ESCAPED_LOOP,
        edits: JSON.stringify(edits),
        options: JSON.stringify(options),
      }),
      { code: DECODED_LOOP, edits, options },
      { chunkSizes: [1, 5, 64] }
    );
  });

  it("keeps JSON-looking text raw for a parameter no schema covers", async () => {
    // With no property schema, the coercion parses JSON-looking text and
    // streaming defers structured progress until the shape is complete.
    await expectBothModes(
      protocol,
      call(
        {
          code: ESCAPED_LOOP,
          extra: '{"q": "&quot;"}',
          items: '["&lt;", "&quot;"]',
        },
        "loose"
      ),
      {
        code: DECODED_LOOP,
        extra: { q: "&quot;" },
        items: ["&lt;", "&quot;"],
      },
      { chunkSizes: [1, 5, 64], toolName: "loose" }
    );
  });

  it.each([
    ["<![CDATA[a &lt; b]]>", "a &lt; b"],
    ["<![CDATA[&amp;]]> &lt;", "&amp; &lt;"],
    // A decoded value is not unwrapped again.
    ["&lt;![CDATA[x]]&gt;", "<![CDATA[x]]>"],
    ["&lt;value&gt;5&lt;/value&gt;", "<value>5</value>"],
  ])(
    "reads %j as %j: CDATA content is never decoded",
    async (written, expected) => {
      await expectBothModes(
        protocol,
        call({ code: ESCAPED_LOOP, note: written }),
        { code: DECODED_LOOP, note: expected },
        { chunkSizes: [1, 4, 64] }
      );
    }
  );

  it("reads back a formatted `Tom &amp; Jerry` as written", async () => {
    const input = { code: "Tom &amp; Jerry", note: "Tom &lt;3" };
    const text = protocol.formatToolCall({
      type: "tool-call",
      toolCallId: "call-1",
      toolName: "run",
      input: JSON.stringify(input),
    });
    await expectBothModes(protocol, text, input, { chunkSizes: [1, 4, 64] });
    // Written bare, the same text is read as escaped.
    expect(
      generateOutput(protocol, call({ code: "Tom &amp; Jerry" }), tools).calls
    ).toEqual([{ toolName: "run", input: { code: "Tom & Jerry" } }]);
  });

  it("keeps streaming deltas monotonic for boolean, number, nullable, and enum parameters", async () => {
    const typedTools: LanguageModelV4FunctionTool[] = [
      {
        type: "function",
        name: "typed",
        inputSchema: {
          type: "object",
          properties: {
            flag: { type: "boolean" },
            neg: { type: "number" },
            sci: { type: "number" },
            padded: { type: "integer" },
            optNull: { type: ["string", "null"] },
            optText: { type: ["string", "null"] },
            anyOfNull: { anyOf: [{ type: "string" }, { type: "null" }] },
            onlyNull: { type: "null" },
            status: { type: "string", enum: ["in progress"] },
          },
        },
      },
    ];
    const text = call(
      {
        flag: "true",
        neg: "-42",
        sci: "1.5e2",
        padded: "05",
        optNull: "null",
        optText: "nullable text",
        anyOfNull: "null",
        onlyNull: "null",
        status: '"in progress"',
      },
      "typed"
    );
    const expected = {
      flag: true,
      neg: -42,
      sci: 150,
      padded: 5,
      optNull: null,
      optText: "nullable text",
      anyOfNull: null,
      onlyNull: null,
      status: "in progress",
    };
    expect(generateOutput(protocol, text, typedTools)).toEqual({
      calls: [{ toolName: "typed", input: expected }],
      text: "",
    });
    for (const size of [1, 3, 11, 256]) {
      const streamed = await streamOutput(protocol, text, typedTools, size);
      expect({ calls: streamed.calls, text: streamed.text }).toEqual({
        calls: [{ toolName: "typed", input: expected }],
        text: "",
      });
      expect(joinedDeltas(streamed.parts)).toBe(finalInput(streamed.parts));
    }
  });

  it("keeps streaming deltas monotonic for untyped CDATA/entity/surrogate prefixes, allOf schemas, and strict key renames", async () => {
    const extraTools: LanguageModelV4FunctionTool[] = [
      { type: "function", name: "loose", inputSchema: { type: "object" } },
      {
        type: "function",
        name: "allof_fn",
        inputSchema: {
          allOf: [
            {
              type: "object",
              additionalProperties: false,
              properties: {
                mode: { type: "string", nullable: true },
                status: { type: "string", enum: ["foo bar"] },
              },
            },
          ],
        } as LanguageModelV4FunctionTool["inputSchema"],
      },
      {
        type: "function",
        name: "strict",
        inputSchema: {
          type: "object",
          additionalProperties: false,
          properties: { user_id: { type: "boolean" } },
          required: ["user_id"],
        },
      },
    ];
    const cases: {
      chunks: string[];
      expected: Record<string, unknown>;
      toolName: string;
    }[] = [
      {
        toolName: "loose",
        chunks: [
          "<tool_call><function=loose><parameter=x><![CDATA[123]]>",
          "abc</parameter></function></tool_call>",
        ],
        expected: { x: "123abc" },
      },
      {
        toolName: "loose",
        chunks: [
          "<tool_call><function=loose><parameter=x><![CDATA[true]]>",
          "ly</parameter></function></tool_call>",
        ],
        expected: { x: "truely" },
      },
      {
        toolName: "loose",
        chunks: [
          '<tool_call><function=loose><parameter=x><![CDATA[{"a":1}]]>',
          " extra</parameter></function></tool_call>",
        ],
        expected: { x: '{"a":1} extra' },
      },
      {
        toolName: "loose",
        chunks: [
          "<tool_call><function=loose><parameter=x>123<",
          "b>hi</b></parameter></function></tool_call>",
        ],
        expected: { x: "123<b>hi</b>" },
      },
      {
        toolName: "loose",
        chunks: [
          "<tool_call><function=loose><parameter=x>123&",
          "amp;foo</parameter></function></tool_call>",
        ],
        expected: { x: "123&foo" },
      },
      {
        toolName: "loose",
        chunks: [
          "<tool_call><function=loose><parameter=x>&#49;",
          "</parameter></function></tool_call>",
        ],
        expected: { x: 1 },
      },
      {
        toolName: "loose",
        chunks: [
          "<tool_call><function=loose><parameter=x>123\uD83D",
          "\uDE00</parameter></function></tool_call>",
        ],
        expected: { x: "123😀" },
      },
      {
        toolName: "allof_fn",
        chunks: [
          "<tool_call><function=allof_fn><parameter=mode>nu",
          'll</parameter><parameter=status>"foo',
          ' bar"</parameter></function></tool_call>',
        ],
        expected: { mode: null, status: "foo bar" },
      },
      {
        toolName: "strict",
        chunks: [
          ..."<tool_call><function=strict><parameter=userId>true</parameter></function></tool_call>",
        ],
        expected: { user_id: true },
      },
    ];
    for (const { chunks, expected, toolName } of cases) {
      const text = chunks.join("");
      expect(generateOutput(protocol, text, extraTools).calls).toEqual([
        { toolName, input: expected },
      ]);
      const errors: string[] = [];
      const stream = new ReadableStream<LanguageModelV4StreamPart>({
        start(controller) {
          for (const chunk of chunks) {
            controller.enqueue({ type: "text-delta", id: "t", delta: chunk });
          }
          controller.enqueue({
            type: "finish",
            finishReason: { unified: "stop", raw: "stop" },
            usage: {
              inputTokens: {
                total: 0,
                noCache: 0,
                cacheRead: 0,
                cacheWrite: 0,
              },
              outputTokens: { total: 0, text: 0, reasoning: 0 },
            },
          });
          controller.close();
        },
      });
      const parts: LanguageModelV4StreamPart[] = [];
      const reader = stream
        .pipeThrough(
          protocol.createStreamParser({
            tools: extraTools,
            options: { onError: (m) => errors.push(m) },
          })
        )
        .getReader();
      while (true) {
        const next = await reader.read();
        if (next.done) {
          break;
        }
        parts.push(next.value);
      }
      expect(errors, text).toEqual([]);
      expect(joinedDeltas(parts), text).toBe(finalInput(parts));
      expect(JSON.parse(finalInput(parts) ?? "{}"), text).toEqual(expected);
    }
  });

  it("escapes `>` in quoted tool names so formatToolCall round-trips", () => {
    const gtTool: LanguageModelV4FunctionTool = {
      type: "function",
      name: "a>b",
      inputSchema: { type: "object", properties: { x: { type: "string" } } },
    };
    const formatted = protocol.formatToolCall({
      type: "tool-call",
      toolCallId: "call-gt",
      toolName: "a>b",
      input: JSON.stringify({ x: "1" }),
    });
    expect(generateOutput(protocol, formatted, [gtTool]).calls).toEqual([
      { toolName: "a>b", input: { x: "1" } },
    ]);
  });

  it("handles allOf additionalProperties precedence, nested allOf, allOf JSON decoding, and strict rename monotonicity", async () => {
    const complexTools: LanguageModelV4FunctionTool[] = [
      {
        type: "function",
        name: "calc",
        inputSchema: {
          type: "object",
          additionalProperties: { type: "number" },
          allOf: [
            {
              type: "object",
              properties: { label: { type: "string" } },
              additionalProperties: true,
            },
          ],
        },
      },
      {
        type: "function",
        name: "nested",
        inputSchema: {
          type: "object",
          additionalProperties: true,
          allOf: [
            {
              type: "object",
              properties: { a: { type: "string" } },
              additionalProperties: false,
              allOf: [
                {
                  type: "object",
                  properties: { flag: { type: "boolean" } },
                  required: ["flag"],
                  additionalProperties: false,
                },
              ],
            },
          ],
        },
      },
      {
        type: "function",
        name: "arr_allof",
        inputSchema: {
          type: "object",
          additionalProperties: true,
          allOf: [
            {
              type: "object",
              properties: {
                items: { type: "array", items: { type: "string" } },
              },
              required: ["items"],
              additionalProperties: false,
            },
          ],
        },
      },
      {
        type: "function",
        name: "create_user",
        inputSchema: {
          type: "object",
          properties: {
            user_id: { type: "string" },
            name: { type: "string" },
          },
          required: ["user_id", "name"],
          additionalProperties: false,
        },
      },
    ];

    expect(
      generateOutput(
        protocol,
        '<tool_call><function=arr_allof><parameter=items>["a &quot; b"]</parameter></function></tool_call>',
        complexTools
      ).calls
    ).toEqual([{ toolName: "arr_allof", input: { items: ["a &quot; b"] } }]);

    for (const [text, expected] of [
      [
        "<tool_call><function=calc><parameter=count>-42</parameter></function></tool_call>",
        { count: -42 },
      ],
      [
        "<tool_call><function=nested><parameter=flag>true</parameter></function></tool_call>",
        { flag: true },
      ],
      [
        "<tool_call><function=create_user><parameter=userId>alice</parameter><parameter=name>Alice</parameter></function></tool_call>",
        { name: "Alice", user_id: "alice" },
      ],
    ] as const) {
      const errors: string[] = [];
      const stream = new ReadableStream<LanguageModelV4StreamPart>({
        start(controller) {
          controller.enqueue({ type: "text-start", id: "t1" });
          for (const ch of text) {
            controller.enqueue({ type: "text-delta", id: "t1", delta: ch });
          }
          controller.enqueue({ type: "text-end", id: "t1" });
          controller.enqueue({
            type: "finish",
            finishReason: { unified: "stop", raw: "stop" },
            usage: {
              inputTokens: {
                total: 0,
                noCache: 0,
                cacheRead: 0,
                cacheWrite: 0,
              },
              outputTokens: { total: 0, text: 0, reasoning: 0 },
            },
          });
          controller.close();
        },
      });
      const parts: LanguageModelV4StreamPart[] = [];
      const reader = stream
        .pipeThrough(
          protocol.createStreamParser({
            tools: complexTools,
            options: { onError: (m) => errors.push(m) },
          })
        )
        .getReader();
      while (true) {
        const next = await reader.read();
        if (next.done) {
          break;
        }
        parts.push(next.value);
      }
      expect(errors, text).toEqual([]);
      expect(joinedDeltas(parts), text).toBe(finalInput(parts));
      expect(JSON.parse(finalInput(parts) ?? "{}"), text).toEqual(expected);
    }

    // Non-strict allOf branches are not applied by coerceByStrictAllOfObjectSchemas,
    // so paramValueKind ignores them and follows the root schema.
    const nonStrictAllOfTools: LanguageModelV4FunctionTool[] = [
      {
        type: "function",
        name: "non_strict",
        inputSchema: {
          type: "object",
          additionalProperties: { type: "string" },
          allOf: [
            {
              type: "object",
              properties: { payload: { type: "object" } },
            },
          ],
        },
      },
      {
        type: "function",
        name: "split_strict",
        inputSchema: {
          type: "object",
          allOf: [
            {
              type: "object",
              properties: { user_id: { type: "string" } },
              required: ["user_id"],
              additionalProperties: false,
            },
            {
              type: "object",
              properties: { tag: { type: "string" } },
              required: ["tag"],
              additionalProperties: false,
            },
          ],
        },
      },
    ];
    expect(
      createQwen3CoderParamValueKindOf(
        "non_strict",
        nonStrictAllOfTools
      )("payload")
    ).toBe("string");

    // Unrelated extra keys and keys declared on another strict allOf branch
    // are not rename candidates, while case/singular-plural matches are.
    expect(
      hasPendingStrictRenameCandidate("create_user", complexTools, [
        "unrelated_extra",
      ])
    ).toBe(false);
    expect(
      hasPendingStrictRenameCandidate("create_user", complexTools, ["userId"])
    ).toBe(true);
    expect(
      hasPendingStrictRenameCandidate("split_strict", nonStrictAllOfTools, [
        "user_id",
        "tag",
      ])
    ).toBe(false);
    expect(
      hasPendingStrictRenameCandidate("split_strict", nonStrictAllOfTools, [
        "userId",
      ])
    ).toBe(true);
  });
});
