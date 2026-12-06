import type { LanguageModelV4FunctionTool } from "@ai-sdk/provider";
import { describe, expect, it } from "vitest";
import { scanForToolCallEnd } from "../../../../core/protocols/morph-xml/stream-tool-call-end";
import { findToolCalls } from "../../../../core/protocols/morph-xml/tool-call-finder";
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
      [
        "<foo><x><![CDATA[<bar><y>2</y></bar>]]></x>",
        twoTools,
        [{ toolName: "foo", input: { x: "<bar><y>2</y></bar>" } }],
      ],
      [
        "<foo>hello\nbar\n<y>2</y>\n",
        twoTools,
        [{ toolName: "bar", input: { y: "2" } }],
      ],
      ["<foo><x><bar></x>", twoTools, []],
    ] as const) {
      expect(runGenerate(raw, [...callTools]).calls, raw).toEqual(expected);
      for (const chunkSize of [1, 5, raw.length]) {
        expect(
          (await runStream(raw, [...callTools], chunkSize)).calls,
          `${raw} chunk=${chunkSize}`
        ).toEqual(expected);
      }
    }

    // Prototype-sensitive text from a discarded unclosed outer call must not
    // leak through stream replay.
    const unsafeOuter = "<foo><__proto__>1</__proto__><bar><y>ok</y></bar>";
    const streamedUnsafe = await runStream(unsafeOuter, twoTools, 5);
    expect(streamedUnsafe.calls).toEqual([
      { toolName: "bar", input: { y: "ok" } },
    ]);
    expect(streamedUnsafe.text).not.toContain("__proto__");

    // Repeated unterminated same-name tags and `<!` sequences stay O(N).
    const nestedUnclosed = "<foo>".repeat(5000);
    expect(findToolCalls(nestedUnclosed, ["foo"])).toHaveLength(1);
    expect(findToolCalls(`<foo>${"<!".repeat(5000)}`, ["foo"])).toHaveLength(1);
  });

  it("keeps scanForToolCallEnd carry bounded on long unterminated tags and whitespace prefixes", () => {
    for (const payload of [
      `<write ${"a".repeat(20_000)}`,
      `<${" ".repeat(10_000)}`,
      `</write${" ".repeat(10_000)}`,
    ]) {
      const state = {
        scanCarry: "",
        scanCarryDroppedLength: 0,
        scanDepth: 0,
        scanOpenTagTailLastNonWs: null as string | null,
        scanSkipUntil: null as string | null,
      };
      let maxCarry = 0;
      for (let i = 0; i < payload.length; i += 10) {
        scanForToolCallEnd(
          state.scanCarry + payload.slice(i, i + 10),
          "write",
          state
        );
        maxCarry = Math.max(maxCarry, state.scanCarry.length);
      }
      expect(maxCarry, payload.slice(0, 12)).toBeLessThanOrEqual(
        "</write ".length + 2
      );
    }

    // Exact offset recovery when whitespace was collapsed inside `</write ...>`.
    const state = {
      scanCarry: "",
      scanCarryDroppedLength: 0,
      scanDepth: 0,
      scanOpenTagTailLastNonWs: null as string | null,
      scanSkipUntil: null as string | null,
    };
    const tail = `</write${" ".repeat(500)}`;
    for (let i = 0; i < tail.length; i += 10) {
      scanForToolCallEnd(
        state.scanCarry + tail.slice(i, i + 10),
        "write",
        state
      );
    }
    const end = scanForToolCallEnd(`${state.scanCarry}>rest`, "write", state);
    expect(state.scanCarry).toBe("</write ");
    expect(state.scanCarryDroppedLength).toBe(499);
    expect(end).toEqual({ index: 0, length: "</write >".length });
    expect(state.scanCarryDroppedLength + state.scanCarry.length).toBe(
      tail.length
    );
  });

  it("shields literal </toolName> inside balanced top-level string properties and preserves parity on unclosed child elements", async () => {
    const docTools = [stringTool("publish_doc", "title", "body")];
    const bodyText =
      'Include <tool_call>ping</tool_call>, # end </publish_doc>, and {"ok": true}.';
    const shieldedRaw = `<publish_doc><title>Parser Guide</title><body>${bodyText}</body></publish_doc>`;
    const unclosedChildRaw =
      "<publish_doc><title>Guide</title><body>line1</publish_doc> trailing text";

    for (const [label, raw, expectedCalls] of [
      [
        "literal </publish_doc> inside <body>...</body>",
        shieldedRaw,
        [
          {
            toolName: "publish_doc",
            input: { title: "Parser Guide", body: bodyText },
          },
        ],
      ],
      [
        "unclosed <body> closed directly by </publish_doc> with trailing prose",
        unclosedChildRaw,
        [
          {
            toolName: "publish_doc",
            input: { title: "Guide", body: "line1" },
          },
        ],
      ],
    ] as const) {
      const generated = runGenerate(raw, docTools);
      expect(generated.calls, label).toEqual(expectedCalls);
      for (const chunkSize of STREAM_CHUNK_SIZES) {
        const streamed = await runStream(raw, docTools, chunkSize);
        expect(streamed.calls, `${label} chunk=${chunkSize}`).toEqual(
          expectedCalls
        );
        expect(streamed.text, `${label} text chunk=${chunkSize}`).toBe(
          generated.text
        );
        expect(streamed.errors, `${label} errors chunk=${chunkSize}`).toEqual(
          []
        );
      }
    }
  });
});
