import type { LanguageModelV4FunctionTool } from "@ai-sdk/provider";
import { describe, expect, it } from "vitest";
import { buildSchemaParamNameMap } from "../../../../core/protocols/qwen3coder/call-syntax";
import { qwen3CoderProtocol } from "../../../../core/protocols/qwen3coder/protocol";

function toolWith(keys: string[]): LanguageModelV4FunctionTool[] {
  return [
    {
      type: "function",
      name: "t",
      inputSchema: {
        type: "object",
        properties: Object.fromEntries(
          keys.map((k) => [k, { type: "string" }])
        ),
      },
    },
  ];
}

describe("qwen3coder bare-tag names that fold together", () => {
  it.each([
    [["Path"], "path", "Path"],
    [["Path", "path"], "path", "path"],
    [["path", "Path"], "path", "path"],
    [["İ", "i"], "i", "i"],
    [["i", "İ"], "i", "i"],
  ])(
    "%j: the bare tag %s maps to %s regardless of key order",
    (keys, folded, expected) => {
      expect(buildSchemaParamNameMap("t", toolWith(keys))?.get(folded)).toBe(
        expected
      );
    }
  );

  it("maps no bare tag when no colliding key is spelled in the folded form", () => {
    const map = buildSchemaParamNameMap("t", toolWith(["Path", "PATH", "x"]));
    expect(map?.has("path")).toBe(false);
    expect(map?.get("x")).toBe("x");
  });

  it("still names each colliding property exactly in the canonical form", () => {
    const text =
      "<tool_call>\n<function=t>\n<parameter=i>\na\n</parameter>\n<parameter=İ>\nb\n</parameter>\n</function>\n</tool_call>";
    const [call] = qwen3CoderProtocol().parseGeneratedText({
      text,
      tools: toolWith(["İ", "i"]),
    });
    expect(JSON.parse((call as { input: string }).input)).toEqual({
      i: "a",
      İ: "b",
    });
  });
});
