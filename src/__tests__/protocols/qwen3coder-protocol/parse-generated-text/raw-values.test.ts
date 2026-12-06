import type { LanguageModelV4FunctionTool } from "@ai-sdk/provider";
import { describe, expect, it } from "vitest";
import { kExaone2Protocol } from "../../../../core/protocols/k-exaone/k-exaone-2-protocol";
import { qwen3CoderProtocol } from "../../../../core/protocols/qwen3coder/protocol";
import {
  generateOutput,
  PARITY_CHUNK_SIZES,
  streamOutput,
} from "../parity.shared";

const editTools: LanguageModelV4FunctionTool[] = [
  {
    type: "function",
    name: "edit",
    inputSchema: {
      type: "object",
      properties: {
        path: { type: "string" },
        edits: {
          type: "array",
          items: {
            type: "object",
            properties: {
              oldText: { type: "string" },
              newText: { type: "string" },
            },
            required: ["oldText", "newText"],
          },
        },
      },
      required: ["path", "edits"],
    },
  },
];

const saveTools: LanguageModelV4FunctionTool[] = [
  {
    type: "function",
    name: "save",
    inputSchema: {
      type: "object",
      properties: { html: { type: "string" } },
      required: ["html"],
    },
  },
];

const protocols = [
  ["qwen3coder", qwen3CoderProtocol()],
  ["k-exaone-2", kExaone2Protocol()],
] as const;

// Live k-exaone-2 output (morph-kimik31, html task): valid JSON whose
// strings contain entity text. Decoding `\"&quot;\"` first broke the JSON,
// and the fallback split it on commas into an array of 8 strings.
const EXPECTED_EDITS = [
  {
    oldText:
      'function escapeHtml(value) {\n  // TODO: only handles "&" so far\n  return String(value).replace(/&/g, "&amp;");\n}',
    newText:
      'function escapeHtml(value) {\n  const replacements = {\n    "&": "&amp;",\n    "<": "&lt;",\n    ">": "&gt;",\n    \'"\': "&quot;",\n    "\'": "&#39;"\n  };\n\n  return String(value).replace(/[&<>"\']/g, character => replacements[character]);\n}',
  },
];
const LIVE_EDIT_CALL = `<tool_call>\n<function=edit>\n<parameter=path>\nsrc/escape.js\n</parameter>\n<parameter=edits>\n${JSON.stringify(EXPECTED_EDITS)}\n</parameter>\n</function>\n</tool_call>`;

const saveCall = (value: string) =>
  `<tool_call>\n<function=save>\n<parameter=html>\n${value}\n</parameter>\n</function>\n</tool_call>`;

describe.each(protocols)("%s raw and escaped values", (_name, protocol) => {
  it("parses JSON whose strings contain entity text without decoding it", async () => {
    const expected = [
      {
        toolName: "edit",
        input: { path: "src/escape.js", edits: EXPECTED_EDITS },
      },
    ];
    expect(generateOutput(protocol, LIVE_EDIT_CALL, editTools).calls).toEqual(
      expected
    );
    // Long text: two chunkings keep the test fast under load.
    for (const size of [2, 64]) {
      const streamed = await streamOutput(
        protocol,
        LIVE_EDIT_CALL,
        editTools,
        size
      );
      expect(streamed.calls).toEqual(expected);
    }
  });

  it.each([
    ["<li>One &amp; two</li>", "<li>One &amp; two</li>"],
    // Fully escaped values are decoded, once (see escaped-values.test.ts).
    ["Fix &lt;T&gt; &amp; more", "Fix <T> & more"],
    ["&amp;lt;Esc&amp;gt; &#39;q&#x27;", "&lt;Esc&gt; 'q'"],
    // CDATA sections are unwrapped wherever they appear in the value.
    ["<![CDATA[a </parameter> b]]>", "a </parameter> b"],
    [
      "keep <![CDATA[</function>]]> and <![CDATA[</tool_call>]]>!",
      "keep </function> and </tool_call>!",
    ],
    ["<![CDATA[x ]]]]><![CDATA[> y]]>", "x ]]> y"],
    ["<![CDATA[&amp; stays]]>", "&amp; stays"],
    // `İ` lowercases to two UTF-16 units; values and deltas keep it as is.
    ["İİ <b>İ</b>", "İİ <b>İ</b>"],
  ])("reads %j as %j in both modes", async (written, expected) => {
    const text = saveCall(written);
    const want = [{ toolName: "save", input: { html: expected } }];
    expect(generateOutput(protocol, text, saveTools)).toEqual({
      calls: want,
      text: "",
    });
    for (const size of PARITY_CHUNK_SIZES) {
      const streamed = await streamOutput(protocol, text, saveTools, size);
      expect(streamed.calls).toEqual(want);
      expect(streamed.text).toBe("");
      // Progress deltas never show CDATA markup the final value unwraps.
      const call = streamed.parts.find((part) => part.type === "tool-call");
      const deltas = streamed.parts
        .flatMap((part) =>
          part.type === "tool-input-delta" ? [part.delta] : []
        )
        .join("");
      expect(deltas).toBe(call?.type === "tool-call" ? call.input : "");
    }
  });
});
