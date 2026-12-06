import type { LanguageModelV4FunctionTool } from "@ai-sdk/provider";
import { describe, expect, it } from "vitest";
import { kExaone2Protocol } from "../../../../core/protocols/k-exaone/k-exaone-2-protocol";
import { qwen3CoderProtocol } from "../../../../core/protocols/qwen3coder/protocol";
import {
  generateOutput,
  PARITY_CHUNK_SIZES,
  streamOutput,
} from "../parity.shared";

const tools: LanguageModelV4FunctionTool[] = [
  {
    type: "function",
    name: "write",
    inputSchema: {
      type: "object",
      properties: {
        path: { type: "string" },
        content: { type: "string" },
        count: { type: "integer" },
        enabled: { type: "boolean" },
        tags: { type: "array", items: { type: "string" } },
      },
      required: ["path", "content"],
    },
  },
];

const protocols = [
  ["qwen3coder", qwen3CoderProtocol()],
  ["k-exaone-2", kExaone2Protocol()],
] as const;

const writeCall = (contentTag: string) =>
  `<tool_call>\n<function=write>\n<parameter=path>\nsrc/a.js\n</parameter>\n${contentTag}\n</function>\n</tool_call>`;

describe.each(protocols)("%s string value whitespace", (_name, protocol) => {
  it.each([
    // The Qwen3-Coder convention: one newline after the open tag and one
    // before the close tag are layout; everything else is kept.
    [
      "<parameter=content>\n\tif (x) {\n\t\treturn a;\n\t}\n\n</parameter>",
      "\tif (x) {\n\t\treturn a;\n\t}\n",
    ],
    [
      "<parameter=content>\n\n\tif (x < 1) {\n\t\treturn a;\n\t}\n\n</parameter>",
      "\n\tif (x < 1) {\n\t\treturn a;\n\t}\n",
    ],
    [
      "<parameter=content>  two leading, one trailing \n</parameter>",
      "  two leading, one trailing ",
    ],
    ["<parameter=content>inline</parameter>", "inline"],
    ["<parameter=content>\n</parameter>", ""],
    ["<parameter=content>\n\n</parameter>", ""],
    ["<parameter=content>\n\n\n</parameter>", "\n"],
    ["<parameter=content>\r\nwindows\r\n</parameter>", "\r\nwindows\r"],
  ])("keeps %j as %j in both modes", async (contentTag, expected) => {
    const text = writeCall(contentTag);
    const want = [
      { toolName: "write", input: { path: "src/a.js", content: expected } },
    ];
    expect(generateOutput(protocol, text, tools).calls).toEqual(want);
    for (const size of PARITY_CHUNK_SIZES) {
      const streamed = await streamOutput(protocol, text, tools, size);
      expect(streamed.calls).toEqual(want);
      const call = streamed.parts.find((part) => part.type === "tool-call");
      const deltas = streamed.parts
        .flatMap((part) =>
          part.type === "tool-input-delta" ? [part.delta] : []
        )
        .join("");
      expect(deltas).toBe(call?.type === "tool-call" ? call.input : "");
    }
  });

  it("still trims non-string values through schema coercion", async () => {
    const text = `<tool_call>\n<function=write>\n<parameter=path>\nsrc/a.js\n</parameter>\n<parameter=content>\nx\n</parameter>\n<parameter=count>\n  42  \n</parameter>\n<parameter=enabled>\n true\n\n</parameter>\n<parameter=tags>\n  ["a", "b"]\n\n</parameter>\n</function>\n</tool_call>`;
    const want = [
      {
        toolName: "write",
        input: {
          path: "src/a.js",
          content: "x",
          count: 42,
          enabled: true,
          tags: ["a", "b"],
        },
      },
    ];
    expect(generateOutput(protocol, text, tools).calls).toEqual(want);
    for (const size of PARITY_CHUNK_SIZES) {
      expect((await streamOutput(protocol, text, tools, size)).calls).toEqual(
        want
      );
    }
  });
});
