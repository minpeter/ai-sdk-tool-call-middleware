import type { LanguageModelV4FunctionTool } from "@ai-sdk/provider";
import { describe, expect, it } from "vitest";
import { scanForToolCallEnd } from "../../../../core/protocols/morph-xml/stream-tool-call-end";
import {
  editTool,
  runGenerate,
  runStream,
  STREAM_CHUNK_SIZES,
  stringTool,
} from "../parity-helpers";

/**
 * The output can end inside a call (EOS, a stop sequence). Generate and
 * stream must agree:
 * - cut inside a value (the last argument element is still open): no call;
 *   generate returns the raw text, the stream drops it unless
 *   emitRawToolCallTextOnError, and both report an `unfinished-tool-call`;
 * - every argument element closed, only the tool's closing tag missing:
 *   the call is emitted in both modes;
 * - text around the tag (prose mentioning the tool): no call, the text is
 *   kept as text and nothing is reported, in both modes.
 */

const writeTool = stringTool("write_file", "path", "content");
const tools = [writeTool];

async function expectNoCallInBothModes(raw: string, toolList = tools) {
  const generated = runGenerate(raw, toolList);
  expect(generated.calls).toEqual([]);
  expect(generated.text).toBe(raw);
  expect(generated.errors.map((error) => error.metadata?.dropReason)).toEqual([
    "unfinished-tool-call",
  ]);
  for (const chunkSize of STREAM_CHUNK_SIZES) {
    const streamed = await runStream(raw, toolList, chunkSize);
    expect(streamed.calls).toEqual([]);
    expect(streamed.text).toBe("");
    expect(streamed.errors.map((error) => error.metadata?.dropReason)).toEqual([
      "unfinished-tool-call",
    ]);
    const withRaw = await runStream(raw, toolList, chunkSize, {
      emitRawToolCallTextOnError: true,
    });
    expect(withRaw.calls).toEqual([]);
    expect(withRaw.text).toBe(raw);
  }
}

async function expectCallInBothModes(
  raw: string,
  expected: unknown,
  toolList = tools
) {
  const generated = runGenerate(raw, toolList);
  expect(generated.calls.map((call) => call.input)).toEqual([expected]);
  expect(generated.text.trim()).toBe("");
  for (const chunkSize of STREAM_CHUNK_SIZES) {
    const streamed = await runStream(raw, toolList, chunkSize);
    expect(streamed.calls.map((call) => call.input)).toEqual([expected]);
    expect(streamed.text.trim()).toBe("");
  }
}

describe("morph-xml: a call the output ends inside", () => {
  it.each([
    [
      "inside a value",
      "<write_file>\n  <path>/tmp/a.txt</path>\n  <content>line 1\nline 2\nli",
    ],
    [
      "inside the value's closing tag",
      "<write_file>\n<path>a</path>\n<content>done</cont",
    ],
    ["inside an argument's opening tag", "<write_file>\n<path>a</path>\n<cont"],
    [
      "inside an opening tag that starts like the tool name",
      "<write_file>\n<path>a</path>\n<write",
    ],
    ["right after the opening tool tag", "<write_file>\n"],
    [
      "inside a nested array item",
      "<edit><path>p</path><edits><item><oldText>a</oldText><newText>b",
    ],
  ])("drops the call when cut %s", async (_label, raw) => {
    await expectNoCallInBothModes(
      raw,
      raw.startsWith("<edit>") ? [editTool] : tools
    );
  });

  it.each([
    ["with nothing after the last argument", ""],
    ["cut inside its closing tag", "\n</write_fi"],
    ["cut right after `<`", "\n<"],
    ["cut right after `</`", "\n</"],
  ])(
    "emits the call when only the tool's closing tag is missing, %s",
    async (_label, tail) => {
      await expectCallInBothModes(
        `<write_file>\n  <path>/tmp/a.txt</path>\n  <content>line 1\nline 2</content>${tail}`,
        { path: "/tmp/a.txt", content: "line 1\nline 2" }
      );
    }
  );

  it("emits the call when the last argument closes with `</ name>`", async () => {
    // The parser reads `</ content>` as a closing tag, so it is closed.
    await expectCallInBothModes(
      "<write_file>\n<path>a</path>\n<content>x</ content>\n",
      { path: "a", content: "x" }
    );
  });

  it("drops the call when a malformed closing tag runs into an open element", async () => {
    // `</config <b>` is no closing tag (another `<` comes before its `>`),
    // so `<config>` and `<b>` are still open: the output ends inside them.
    const configTool: LanguageModelV4FunctionTool = {
      type: "function",
      name: "cfg",
      inputSchema: {
        type: "object",
        properties: {
          config: {
            type: "object",
            properties: { a: { type: "number" }, b: { type: "number" } },
          },
        },
      },
    };
    await expectNoCallInBothModes("<cfg><config><a>1</a></config <b>\n", [
      configTool,
    ]);
  });

  it("emits a cut-off call with a complete nested array", async () => {
    await expectCallInBothModes(
      "<edit>\n<path>p</path>\n<edits><item><oldText>a</oldText><newText>b</newText></item></edits>\n",
      { path: "p", edits: [{ oldText: "a", newText: "b" }] },
      [editTool]
    );
  });

  it("keeps text before a dropped call in both modes", async () => {
    const raw = "Writing it now.\n<write_file><path>a</path><content>x";
    const generated = runGenerate(raw, tools);
    expect(generated.calls).toEqual([]);
    expect(generated.text).toBe(raw);
    const streamed = await runStream(raw, tools, 4);
    expect(streamed.calls).toEqual([]);
    expect(streamed.text).toBe("Writing it now.\n");
  });

  it("treats a trailing tag mention in prose as text, not a call", async () => {
    const raw = "Use <write_file> to save the file.";
    const generated = runGenerate(raw, tools);
    expect(generated).toMatchObject({ calls: [], text: raw, errors: [] });
    for (const chunkSize of STREAM_CHUNK_SIZES) {
      expect(await runStream(raw, tools, chunkSize)).toMatchObject({
        calls: [],
        text: raw,
        errors: [],
      });
    }
  });

  it("recovers a closed inner call inside an unclosed outer call in both modes", async () => {
    const twoTools: LanguageModelV4FunctionTool[] = [
      {
        type: "function",
        name: "foo",
        inputSchema: {
          type: "object",
          properties: { x: { type: "string" } },
        },
      },
      {
        type: "function",
        name: "bar",
        inputSchema: {
          type: "object",
          properties: { y: { type: "string" } },
        },
      },
    ];
    for (const [raw, callTools, expected] of [
      [
        "<foo><x>1</x><bar><y>2</y></bar>",
        twoTools,
        [{ toolName: "bar", input: { y: "2" } }],
      ],
      [
        "<write_file><path>a</path><content>1<write_file><path>b</path><content>2</content></write_file>",
        tools,
        [{ toolName: "write_file", input: { path: "b", content: "2" } }],
      ],
    ] as const) {
      expect(runGenerate(raw, [...callTools]).calls, raw).toEqual(expected);
      for (const chunkSize of [1, 5, raw.length]) {
        expect(
          (await runStream(raw, [...callTools], chunkSize)).calls,
          `${raw} chunk=${chunkSize}`
        ).toEqual(expected);
      }
    }
  });

  it("keeps scanForToolCallEnd carry bounded on long unterminated nested open tags", () => {
    const state = {
      scanCarry: "",
      scanDepth: 0,
      scanOpenTagTailLastNonWs: null as string | null,
      scanSkipUntil: null as string | null,
    };
    const payload = `<write ${"a".repeat(20_000)}`;
    let maxCarry = 0;
    for (let i = 0; i < payload.length; i += 10) {
      scanForToolCallEnd(
        state.scanCarry + payload.slice(i, i + 10),
        "write",
        state
      );
      maxCarry = Math.max(maxCarry, state.scanCarry.length);
    }
    expect(maxCarry).toBeLessThanOrEqual("<write".length);
    expect(state.scanDepth).toBe(0);
    // Closing `>` after the tail increments scanDepth once.
    scanForToolCallEnd(">", "write", state);
    expect(state.scanDepth).toBe(1);
    expect(state.scanOpenTagTailLastNonWs).toBeNull();
  });
});
