import type { LanguageModelV4FunctionTool } from "@ai-sdk/provider";
import { describe, expect, it } from "vitest";
import { runGenerate, runStream, STREAM_CHUNK_SIZES } from "../parity-helpers";

/**
 * A nullable string reads a literal `null` as JSON null (formatToolCall
 * writes null that way). While its value streams in, the progress input
 * must not open a string for it until the text can no longer be `null`, or
 * the final input does not extend the emitted deltas.
 */

const S = { type: "string" };

const noteTool: LanguageModelV4FunctionTool = {
  type: "function",
  name: "note",
  inputSchema: {
    type: "object",
    properties: {
      title: S,
      body: { anyOf: [S, { type: "null" }] },
      tag: { type: ["string", "null"] },
      after: S,
    },
  },
};

describe("morph-xml stream: progress for nullable strings", () => {
  it.each([
    [
      "null in an anyOf nullable",
      "<note><title>t</title><body>null</body><after>x</after></note>",
      { title: "t", body: null, after: "x" },
    ],
    [
      "padded null in a type-array nullable",
      "<note><title>t</title><tag> null </tag></note>",
      { title: "t", tag: null },
    ],
    [
      "a string that starts like null",
      "<note><title>t</title><body>nu ll</body></note>",
      { title: "t", body: "nu ll" },
    ],
    [
      "an empty string",
      "<note><title>t</title><body></body></note>",
      { title: "t", body: "" },
    ],
    [
      "a longer string",
      "<note><title>t</title><body>nullable text</body></note>",
      { title: "t", body: "nullable text" },
    ],
    [
      "CDATA-wrapped null",
      "<note><title>t</title><body><![CDATA[null]]></body></note>",
      { title: "t", body: null },
    ],
    [
      "split CDATA null (head in CDATA)",
      "<note><title>t</title><body><![CDATA[nu]]>ll</body></note>",
      { title: "t", body: null },
    ],
    [
      "split CDATA null (tail in CDATA)",
      "<note><title>t</title><body>nu<![CDATA[ll]]></body></note>",
      { title: "t", body: null },
    ],
    [
      "decimal entity-encoded null",
      "<note><title>t</title><body>&#110;ull</body></note>",
      { title: "t", body: null },
    ],
    [
      "hex entity-encoded null",
      "<note><title>t</title><body>&#x6e;ull</body></note>",
      { title: "t", body: null },
    ],
  ])(
    "%s: deltas are a prefix of the final input",
    async (_label, raw, expected) => {
      expect(runGenerate(raw, [noteTool]).calls).toEqual([
        { toolName: "note", input: expected },
      ]);
      for (const chunkSize of STREAM_CHUNK_SIZES) {
        const streamed = await runStream(raw, [noteTool], chunkSize);
        expect(streamed.calls).toEqual([{ toolName: "note", input: expected }]);
        expect(streamed.errors).toEqual([]);
        const [id] = Object.keys(streamed.inputs);
        expect(streamed.deltas[id]).toBe(streamed.inputs[id]);
      }
    }
  );

  it("keeps streaming deltas monotonic for OpenAPI nullable:true strings and non-string unions", async () => {
    const openApiNullableTool: LanguageModelV4FunctionTool = {
      type: "function",
      name: "fn",
      inputSchema: {
        type: "object",
        properties: {
          v: { type: "string", nullable: true },
        },
      },
    };
    const unionTool: LanguageModelV4FunctionTool = {
      type: "function",
      name: "fn",
      inputSchema: {
        type: "object",
        properties: {
          numOrStr: { type: ["number", "string"] },
          objOrStr: {
            anyOf: [
              { type: "string" },
              { type: "object", properties: { a: { type: "number" } } },
            ],
          },
        },
      },
    };
    for (const [tool, raw, expected] of [
      [openApiNullableTool, "<fn><v>null</v></fn>", { v: null }],
      [
        unionTool,
        "<fn><numOrStr>123</numOrStr><objOrStr><a>1</a></objOrStr></fn>",
        { numOrStr: 123, objOrStr: { a: "1" } },
      ],
    ] as const) {
      for (const chunkSize of [1, 3, 7]) {
        const streamed = await runStream(raw, [tool], chunkSize);
        expect(streamed.calls).toEqual([{ toolName: "fn", input: expected }]);
        expect(streamed.errors).toEqual([]);
        const [id] = Object.keys(streamed.inputs);
        expect(streamed.deltas[id]).toBe(streamed.inputs[id]);
      }
    }

    // Nullable strings expressed through `allOf` still stream incremental progress
    // while remaining monotonic for both string and null values.
    const allOfNullableTool: LanguageModelV4FunctionTool = {
      type: "function",
      name: "fn",
      inputSchema: {
        type: "object",
        properties: {
          v: {
            allOf: [
              { anyOf: [{ type: "string" }, { type: "null" }] },
              { minLength: 1 },
            ],
          },
        },
      },
    };
    for (const [raw, expected] of [
      ["<fn><v>hello world</v></fn>", { v: "hello world" }],
      ["<fn><v>null</v></fn>", { v: null }],
    ] as const) {
      const streamed = await runStream(raw, [allOfNullableTool], 2);
      expect(streamed.calls).toEqual([{ toolName: "fn", input: expected }]);
      expect(streamed.errors).toEqual([]);
      const [id] = Object.keys(streamed.inputs);
      expect(streamed.deltas[id]).toBe(streamed.inputs[id]);
    }
  });
});
