import type { LanguageModelV4FunctionTool } from "@ai-sdk/provider";
import { convertReadableStreamToArray } from "@ai-sdk/provider-utils/test";
import { describe, expect, it, vi } from "vitest";
import { yamlXmlProtocol } from "../../../../core/protocols/yaml-xml/protocol";
import {
  createChunkedStream,
  pipeWithTransformer,
} from "../../../test-helpers";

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

function toChunks(text: string, size: number): string[] {
  const chunks: string[] = [];
  for (let i = 0; i < text.length; i += size) {
    chunks.push(text.slice(i, i + size));
  }
  return chunks;
}

describe("yamlXmlProtocol live-variant salvage", () => {
  it("keeps ordinary prose mentioning tool_call as plain text", async () => {
    const p = yamlXmlProtocol();
    const text = "The <tool_call> wrapper is not used by this format.";
    const out = await convertReadableStreamToArray(
      pipeWithTransformer(
        createChunkedStream(toChunks(text, 3)),
        p.createStreamParser({ tools: writeFileTools })
      )
    );
    expect(out.some((part) => part.type === "tool-call")).toBe(false);
    const flushed = out
      .filter((part) => part.type === "text-delta")
      .map((part) => (part as { delta: string }).delta)
      .join("");
    expect(flushed).toBe(text);
  });

  it("repairs unindented block scalars while preserving preceding YAML objects, quoted strings, and streaming delta monotonicity", async () => {
    const bundleTools: LanguageModelV4FunctionTool[] = [
      {
        type: "function",
        name: "publish_bundle",
        description: "Publish a code bundle.",
        inputSchema: {
          type: "object",
          properties: {
            tags: { type: "array", items: { type: "string" } },
            meta: {
              type: "object",
              properties: {
                draft: { type: "boolean" },
                retries: { type: "number" },
              },
            },
            header: { type: "string" },
            code: { type: "string" },
            footer: { type: "string" },
          },
          required: ["tags", "meta", "header", "code", "footer"],
        },
      },
    ];
    const unindentedYaml = [
      "<publish_bundle>",
      "tags: []",
      "meta:",
      "  draft: false",
      "  retries: 0",
      'header: "#include <stdio.h> // <!-- start"',
      "code: |",
      "",
      "const f1 = (a) => a + 1;",
      "function check() {",
      "  return f1(1);",
      "}",
      'footer: "end --> ??"',
      "</publish_bundle>",
    ].join("\n");

    const expected = {
      tags: [],
      meta: { draft: false, retries: 0 },
      header: "#include <stdio.h> // <!-- start",
      code: "\nconst f1 = (a) => a + 1;\nfunction check() {\n  return f1(1);\n}\n",
      footer: "end --> ??",
    };

    const p = yamlXmlProtocol();
    const generated = p.parseGeneratedText({
      text: unindentedYaml,
      tools: bundleTools,
    });
    const genCall = generated.find((part) => part.type === "tool-call");
    expect(genCall?.type).toBe("tool-call");
    expect(JSON.parse((genCall as { input: string }).input)).toEqual(expected);

    for (const chunkSize of [1, 7]) {
      const onError = vi.fn();
      const out = await convertReadableStreamToArray(
        pipeWithTransformer(
          createChunkedStream(toChunks(unindentedYaml, chunkSize)),
          p.createStreamParser({ tools: bundleTools, options: { onError } })
        )
      );
      const deltas = out
        .filter((part) => part.type === "tool-input-delta")
        .map((part) => (part as { delta: string }).delta)
        .join("");
      const call = out.find((part) => part.type === "tool-call") as
        | { input: string }
        | undefined;
      expect(onError).not.toHaveBeenCalled();
      expect(call).toBeDefined();
      expect(deltas).toBe(call?.input);
      expect(JSON.parse(call?.input ?? "{}")).toEqual(expected);
    }
  });

  it("keeps non-JSON <tool_call><function=...> prose blocks as text with generate/stream parity (live k-exaone-v2.5)", async () => {
    const p = yamlXmlProtocol();
    const text = [
      "<tool_call>",
      "<function=write_file>",
      "...",
      "</function>",
      "</tool_call>",
      "No, not here. Use YAML tags directly:",
      "<write_file>",
      "path: app.js",
      "content: console.log(1);",
      "</write_file>",
    ].join("\n");

    const expectedPrefix = text.slice(0, text.indexOf("<write_file>"));
    const genParts = p.parseGeneratedText({ text, tools: writeFileTools });
    const genCalls = genParts
      .filter((part) => part.type === "tool-call")
      .map((part) => ({
        toolName: part.toolName,
        input: JSON.parse(part.input),
      }));
    const genText = genParts
      .filter((part) => part.type === "text")
      .map((part) => part.text)
      .join("");

    expect(genCalls).toEqual([
      {
        toolName: "write_file",
        input: { path: "app.js", content: "console.log(1);" },
      },
    ]);
    expect(genText).toBe(expectedPrefix);

    for (const chunkSize of [1, 7, text.length]) {
      const out = await convertReadableStreamToArray(
        pipeWithTransformer(
          createChunkedStream(toChunks(text, chunkSize)),
          p.createStreamParser({ tools: writeFileTools })
        )
      );
      const streamedCalls = out
        .filter((part) => part.type === "tool-call")
        .map((part) => ({
          toolName: part.toolName,
          input: JSON.parse(part.input),
        }));
      const streamedText = out
        .filter((part) => part.type === "text-delta")
        .map((part) => part.delta)
        .join("");
      expect(streamedCalls).toEqual(genCalls);
      expect(streamedText).toBe(expectedPrefix);
    }
  });
});
