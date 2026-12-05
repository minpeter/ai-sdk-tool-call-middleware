import { describe, expect, it } from "vitest";
import { qwen3CoderProtocol } from "../../../../core/protocols/qwen3coder/protocol";
import { emptyFunctionTools } from "../../../fixtures/function-tools";

describe("qwen3CoderProtocol", () => {
  const tools = emptyFunctionTools;

  it("formatToolCall emits Qwen3CoderProtocol markup that round-trips through parseGeneratedText", () => {
    const p = qwen3CoderProtocol();
    const formatted = p.formatToolCall({
      type: "tool-call",
      toolCallId: "id",
      toolName: "test_tool",
      input: JSON.stringify({ x: "1", y: ["2", "3"] }),
    });

    // The native template's layout; arrays are written as JSON.
    expect(formatted).toBe(
      '<tool_call>\n<function=test_tool>\n<parameter=x>\n1\n</parameter>\n<parameter=y>\n["2","3"]\n</parameter>\n</function>\n</tool_call>'
    );

    const parsed = p.parseGeneratedText({
      text: `prefix ${formatted} suffix`,
      tools: [
        {
          type: "function",
          name: "test_tool",
          inputSchema: {
            type: "object",
            properties: {
              x: { type: "string" },
              y: { type: "array", items: { type: "string" } },
            },
          },
        },
      ],
    });
    const calls = parsed.filter((x) => x.type === "tool-call");
    expect(calls).toHaveLength(1);
    const [call] = calls;
    if (call?.type !== "tool-call") {
      throw new Error("Expected tool-call part");
    }
    expect(call.toolName).toBe("test_tool");
    expect(JSON.parse(call.input)).toEqual({ x: "1", y: ["2", "3"] });
  });

  it("formatToolCall serializes booleans like the Qwen3-Coder template and null as null", () => {
    const p = qwen3CoderProtocol();
    const formatted = p.formatToolCall({
      type: "tool-call",
      toolCallId: "id",
      toolName: "test_tool",
      input: JSON.stringify({ strict: false, enabled: true, optional: null }),
    });

    expect(formatted).toContain("<parameter=strict>\nFalse\n</parameter>");
    expect(formatted).toContain("<parameter=enabled>\nTrue\n</parameter>");
    // A literal null, which schema coercion reads as null for nullable
    // schemas (the template's Python `None` came back as a string).
    expect(formatted).toContain("<parameter=optional>\nnull\n</parameter>");
  });

  it("formatToolCall quotes only names the bare shorthand cannot carry", () => {
    const p = qwen3CoderProtocol();
    const formatted = p.formatToolCall({
      type: "tool-call",
      toolCallId: "id",
      toolName: "group/search tool",
      input: JSON.stringify({
        "icon/default": "star",
        "display name": "Weather",
      }),
    });

    expect(formatted).toContain('<function="group/search tool">');
    expect(formatted).toContain(
      '<parameter="icon/default">\nstar\n</parameter>'
    );
    expect(formatted).toContain(
      '<parameter="display name">\nWeather\n</parameter>'
    );

    const parsed = p.parseGeneratedText({
      text: `prefix ${formatted} suffix`,
      tools,
    });
    const calls = parsed.filter((x) => x.type === "tool-call");
    expect(calls).toHaveLength(1);
    const [call] = calls;
    if (call?.type !== "tool-call") {
      throw new Error("Expected tool-call part");
    }
    expect(call.toolName).toBe("group/search tool");
    expect(JSON.parse(call.input)).toEqual({
      "icon/default": "star",
      "display name": "Weather",
    });
  });
});
