import type { LanguageModelV4FunctionTool } from "@ai-sdk/provider";
import { convertReadableStreamToArray } from "@ai-sdk/provider-utils/test";
import { describe, expect, it, vi } from "vitest";
import { YamlBodyScanner } from "../../../../core/protocols/yaml-xml/body-scanner";
import { yamlXmlProtocol } from "../../../../core/protocols/yaml-xml/protocol";
import {
  createChunkedStream,
  pipeWithTransformer,
} from "../../../test-helpers";

// Malformed-but-recoverable shapes captured verbatim from live models
// (Mistral Small, IBM Granite 4.0) running under the YAML-XML prompt.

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

// Mistral Small: multi-line string value emitted as an unquoted plain scalar
// starting with a Python docstring — invalid YAML.
const UNQUOTED_MULTILINE_OUTPUT = `<write_file>
path: fizzbuzz.py
content: """Classic interview question.

The FizzBuzz problem: for numbers 1 to n, return:
- "Fizz" if divisible by 3
- "Buzz" if divisible by 5
"""

def fizzbuzz(n):
    """Return the FizzBuzz result."""
    if n % 15 == 0:
        return "FizzBuzz"
    return str(n)
</write_file>`;

// IBM Granite 4.0: Hermes-style JSON payload inside a <tool_call> wrapper,
// unclosed and with an unbalanced tail.
const HERMES_JSON_OUTPUT = `<tool_call>
{"name":"write_file","arguments":{"path":"fizzbuzz.py","content":"def fizzbuzz(n):\\n    return str(n)\\n","mood":"sunny"}}`;
const PROTOTYPE_SENSITIVE_HERMES_JSON_OUTPUT = `<tool_call>
{"name":"write_file","arguments":{"path":"fizzbuzz.py","content":"body","constructor":{"polluted":true}}}
</tool_call>`;

function toChunks(text: string, size: number): string[] {
  const chunks: string[] = [];
  for (let i = 0; i < text.length; i += size) {
    chunks.push(text.slice(i, i + size));
  }
  return chunks;
}

describe("yamlXmlProtocol live-variant salvage", () => {
  it("recovers unquoted multi-line string scalars via schema-keyed salvage", () => {
    const p = yamlXmlProtocol();
    const out = p.parseGeneratedText({
      text: UNQUOTED_MULTILINE_OUTPUT,
      tools: writeFileTools,
    });

    const call = out.find((part) => part.type === "tool-call");
    if (call?.type !== "tool-call") {
      throw new Error("Expected tool-call part");
    }
    expect(call.toolName).toBe("write_file");
    const input = JSON.parse(call.input) as Record<string, string>;
    expect(input.path).toBe("fizzbuzz.py");
    expect(input.content).toContain('"""Classic interview question.');
    expect(input.content).toContain("def fizzbuzz(n):");
    expect(input.content).toContain('return "FizzBuzz"');
  });

  it("preserves leading and trailing whitespace in schema-keyed raw strings", () => {
    const p = yamlXmlProtocol();
    const contentWithTrailingSpaces = `   leading spaces
  indented line
${"trailing spaces   "}`;
    const out = p.parseGeneratedText({
      text: `<write_file>
path: out.txt
content:${contentWithTrailingSpaces}
</write_file>`,
      tools: writeFileTools,
    });

    const call = out.find((part) => part.type === "tool-call");
    if (call?.type !== "tool-call") {
      throw new Error("Expected tool-call part");
    }
    const input = JSON.parse(call.input) as Record<string, string>;
    expect(input.content).toBe(
      "  leading spaces\n  indented line\ntrailing spaces   \n"
    );
  });

  for (const chunkSize of [1, 7]) {
    it(`recovers unquoted multi-line scalars when streamed with chunk size ${chunkSize}`, async () => {
      const p = yamlXmlProtocol();
      const out = await convertReadableStreamToArray(
        pipeWithTransformer(
          createChunkedStream(toChunks(UNQUOTED_MULTILINE_OUTPUT, chunkSize)),
          p.createStreamParser({ tools: writeFileTools })
        )
      );

      const call = out.find((part) => part.type === "tool-call");
      if (call?.type !== "tool-call") {
        throw new Error("Expected streamed tool-call part");
      }
      expect(call.toolName).toBe("write_file");
      const input = JSON.parse(call.input) as Record<string, string>;
      expect(input.path).toBe("fizzbuzz.py");
      expect(input.content).toContain("def fizzbuzz(n):");
    });
  }

  it("salvages Hermes-style JSON inside <tool_call> in parseGeneratedText", () => {
    const p = yamlXmlProtocol();
    const out = p.parseGeneratedText({
      text: HERMES_JSON_OUTPUT,
      tools: writeFileTools,
    });

    const call = out.find((part) => part.type === "tool-call");
    if (call?.type !== "tool-call") {
      throw new Error("Expected tool-call part");
    }
    expect(call.toolName).toBe("write_file");
    expect(JSON.parse(call.input)).toEqual({
      path: "fizzbuzz.py",
      content: "def fizzbuzz(n):\n    return str(n)\n",
    });
  });

  it("does not treat prefixed wrapper tags as foreign tool_call blocks", () => {
    const p = yamlXmlProtocol();
    const text =
      '<tool_callback>\n{"name":"write_file","arguments":{"path":"x.txt","content":"body"}}\n</tool_call>';
    const out = p.parseGeneratedText({
      text,
      tools: writeFileTools,
    });

    expect(out.some((part) => part.type === "tool-call")).toBe(false);
    expect(
      out
        .filter((part) => part.type === "text")
        .map((part) => (part as { text: string }).text)
        .join("")
    ).toBe(text);
  });

  it("salvages foreign JSON even when a JSON string mentions a real tool tag", () => {
    const p = yamlXmlProtocol();
    const out = p.parseGeneratedText({
      text: `<tool_call>
{"name":"write_file","arguments":{"path":"notes.txt","content":"literal <write_file> text"}}
</tool_call>`,
      tools: writeFileTools,
    });

    const call = out.find((part) => part.type === "tool-call");
    if (call?.type !== "tool-call") {
      throw new Error("Expected tool-call part");
    }
    expect(call.toolName).toBe("write_file");
    expect(JSON.parse(call.input)).toEqual({
      path: "notes.txt",
      content: "literal <write_file> text",
    });
  });

  it("does not leak prototype-sensitive foreign JSON in parseGeneratedText", () => {
    const p = yamlXmlProtocol();
    const out = p.parseGeneratedText({
      text: PROTOTYPE_SENSITIVE_HERMES_JSON_OUTPUT,
      tools: writeFileTools,
    });

    expect(out.some((part) => part.type === "tool-call")).toBe(false);
    const textOut = out
      .filter((part) => part.type === "text")
      .map((part) => (part as { text: string }).text)
      .join("");
    expect(textOut).not.toContain("constructor");
    expect(textOut).not.toContain("<tool_call>");
  });

  for (const chunkSize of [1, 7]) {
    it(`salvages Hermes-style JSON in <tool_call> when streamed with chunk size ${chunkSize}`, async () => {
      const p = yamlXmlProtocol();
      const out = await convertReadableStreamToArray(
        pipeWithTransformer(
          createChunkedStream(toChunks(HERMES_JSON_OUTPUT, chunkSize)),
          p.createStreamParser({ tools: writeFileTools })
        )
      );

      const call = out.find((part) => part.type === "tool-call");
      if (call?.type !== "tool-call") {
        throw new Error("Expected streamed tool-call part");
      }
      expect(call.toolName).toBe("write_file");
      expect(JSON.parse(call.input)).toEqual({
        path: "fizzbuzz.py",
        content: "def fizzbuzz(n):\n    return str(n)\n",
      });

      const leakedText = out
        .filter((part) => part.type === "text-delta")
        .map((part) => (part as { delta: string }).delta)
        .join("");
      expect(leakedText).not.toContain("<tool_call");
      expect(leakedText).not.toContain('{"name"');

      const toolInputDeltas = out
        .filter((part) => part.type === "tool-input-delta")
        .map((part) => (part as { delta: string }).delta)
        .join("");
      expect(toolInputDeltas).not.toContain("mood");
    });
  }

  for (const chunkSize of [1, 7]) {
    it(`does not leak prototype-sensitive foreign JSON when streamed with chunk size ${chunkSize}`, async () => {
      const p = yamlXmlProtocol();
      const out = await convertReadableStreamToArray(
        pipeWithTransformer(
          createChunkedStream(
            toChunks(PROTOTYPE_SENSITIVE_HERMES_JSON_OUTPUT, chunkSize)
          ),
          p.createStreamParser({ tools: writeFileTools })
        )
      );

      expect(out.some((part) => part.type === "tool-call")).toBe(false);
      const textOut = out
        .filter((part) => part.type === "text-delta")
        .map((part) => (part as { delta: string }).delta)
        .join("");
      expect(textOut).not.toContain("constructor");
      expect(textOut).not.toContain("<tool_call>");
    });
  }

  it("salvages a foreign block after text whose lowercase form is longer (İ)", async () => {
    // "İ".toLowerCase() is two code units; marker offsets must still point
    // into the original text.
    const text = `İstanbul İ: <TOOL_CALL>{"name":"write_file","arguments":{"path":"a.txt","content":"x"}}</TOOL_CALL> done`;
    const expected = { path: "a.txt", content: "x" };
    const generated = yamlXmlProtocol().parseGeneratedText({
      text,
      tools: writeFileTools,
    });
    expect(
      generated
        .filter((part) => part.type === "tool-call")
        .map((part) => JSON.parse((part as { input: string }).input))
    ).toEqual([expected]);
    for (const chunkSize of [1, 7, text.length]) {
      const out = await convertReadableStreamToArray(
        pipeWithTransformer(
          createChunkedStream(toChunks(text, chunkSize)),
          yamlXmlProtocol().createStreamParser({ tools: writeFileTools })
        )
      );
      expect(
        out
          .filter((part) => part.type === "tool-call")
          .map((part) => JSON.parse((part as { input: string }).input))
      ).toEqual([expected]);
      expect(
        out
          .filter((part) => part.type === "text-delta")
          .map((part) => (part as { delta: string }).delta)
          .join("")
      ).toBe("İstanbul İ:  done");
    }
  });

  it("reads past many foreign blocks holding tool tags without rereading the rest", () => {
    // Each block's JSON string mentions `<write_file>`. Once a block is
    // recovered, the search goes on after it; no later call body is read
    // again, so the body scans grow with the calls, not their square.
    const block =
      '<tool_call>{"name":"write_file","arguments":{"path":"a","content":"see <write_file> here"}}</tool_call>\n';
    const count = 200;
    const text = `${block.repeat(count)}<write_file>\npath: b\ncontent: last\n</write_file>`;
    const scan = vi.spyOn(YamlBodyScanner.prototype, "scan");
    let out: ReturnType<
      ReturnType<typeof yamlXmlProtocol>["parseGeneratedText"]
    >;
    let scans: number;
    try {
      out = yamlXmlProtocol().parseGeneratedText({
        text,
        tools: writeFileTools,
      });
      scans = scan.mock.calls.length;
    } finally {
      scan.mockRestore();
    }
    const calls = out.filter((part) => part.type === "tool-call");
    expect(calls).toHaveLength(count + 1);
    expect(JSON.parse((calls.at(-1) as { input: string }).input)).toEqual({
      path: "b",
      content: "last",
    });
    // Only the last, real call is read (the tag in the first block is
    // checked against its block before its body is scanned).
    expect(scans).toBe(1);
  });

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

  it("does not truncate foreign JSON <tool_call> blocks on literal </tool_call> inside JSON strings", async () => {
    const p = yamlXmlProtocol();
    const text =
      '<tool_call>{"name":"write_file","arguments":{"path":"doc.md","content":"literal </tool_call> inside string"}}</tool_call>';
    const expected = [
      {
        toolName: "write_file",
        input: {
          path: "doc.md",
          content: "literal </tool_call> inside string",
        },
      },
    ];
    const genCalls = p
      .parseGeneratedText({ text, tools: writeFileTools })
      .filter((part) => part.type === "tool-call")
      .map((part) => ({
        toolName: part.toolName,
        input: JSON.parse(part.input),
      }));
    expect(genCalls).toEqual(expected);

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
      expect(streamedCalls, `chunkSize=${chunkSize}`).toEqual(expected);
      expect(
        out
          .filter((part) => part.type === "text-delta")
          .map((part) => part.delta)
          .join(""),
        `chunkSize=${chunkSize}`
      ).toBe("");
    }
  });

  it("uses an explicit block indent indicator when repairing unindented block scalars whose first line is indented", () => {
    const p = yamlXmlProtocol();
    const text =
      "<write_file>\npath: a.py\ncontent: |\n  first\nsecond\n</write_file>";
    const calls = p
      .parseGeneratedText({ text, tools: writeFileTools })
      .filter((part) => part.type === "tool-call")
      .map((part) => ({
        toolName: part.toolName,
        input: JSON.parse(part.input),
      }));
    expect(calls).toEqual([
      {
        toolName: "write_file",
        input: {
          path: "a.py",
          content: "  first\nsecond\n",
        },
      },
    ]);
  });
});
