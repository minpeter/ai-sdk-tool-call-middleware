import type { LanguageModelV4FunctionTool } from "@ai-sdk/provider";
import { describe, expect, it } from "vitest";
import { yamlXmlProtocol } from "../../../../core/protocols/yaml-xml/protocol";
import { findToolCalls } from "../../../../core/protocols/yaml-xml/tag-finding";

const tools: LanguageModelV4FunctionTool[] = [
  {
    type: "function",
    name: "run_code",
    description: "Run a program.",
    inputSchema: {
      type: "object",
      properties: { js: { type: "string" } },
      required: ["js"],
      additionalProperties: false,
    },
  },
];

function parseJs(text: string) {
  const out = yamlXmlProtocol().parseGeneratedText({
    text,
    tools,
    options: {},
  });
  const calls = out.filter((c) => c.type === "tool-call");
  expect(calls).toHaveLength(1);
  return JSON.parse((calls[0] as { input: string }).input).js as string;
}

describe("yamlXmlProtocol parseGeneratedText with bare angle brackets", () => {
  const programs = [
    "return 1 < 2;",
    "return 2 > 1 && 1 < 2;",
    "const a: Array<number> = [1];\nreturn a.length < 3;",
    "for (let i = 0; i < n; i++) {}\nreturn i <= n;",
    "if (a <b) return x;",
    'const close = "</" + tag;',
    "if (a <!b) run();",
    "const tpl = '<?php';",
    "// <!-- not a comment",
  ];

  for (const js of programs) {
    it(`round-trips ${JSON.stringify(js)} from its own formatter`, () => {
      const text = yamlXmlProtocol().formatToolCall({
        type: "tool-call",
        toolCallId: "call",
        toolName: "run_code",
        input: JSON.stringify({ js }),
      });
      expect(parseJs(text)).toBe(js);
    });
  }

  it("parses a raw block scalar containing a comparison", () => {
    const text =
      "<run_code>\njs: |\n  const ok = a < b;\n  return ok;\n</run_code>";
    expect(parseJs(text)).toBe("const ok = a < b;\nreturn ok;\n");
  });

  it("parses a raw PHP block without a closing `?>`", () => {
    const text = "<run_code>\njs: |\n  <?php\n  echo 'hi';\n</run_code>";
    expect(parseJs(text)).toBe("<?php\necho 'hi';\n");
  });

  it("keeps the closing-tag scan linear for long runs of bare `<`", () => {
    const text = `<run_code>\njs: "${"<".repeat(400_000)}"\n</run_code>`;
    const started = performance.now();
    expect(findToolCalls(text, ["run_code"])).toHaveLength(1);
    // A quadratic scan takes close to a second here; linear is a few ms.
    expect(performance.now() - started).toBeLessThan(300);
  });

  it("still tracks a nested tool tag after a bare `<`", () => {
    const text =
      "<run_code>\njs: x < y\n</run_code>\n<run_code>\njs: return 1;\n</run_code>";
    const out = yamlXmlProtocol().parseGeneratedText({
      text,
      tools,
      options: {},
    });
    expect(out.filter((c) => c.type === "tool-call")).toHaveLength(2);
  });
});
