import type { LanguageModelV4FunctionTool } from "@ai-sdk/provider";
import { describe, expect, it } from "vitest";
import {
  createQwen3CoderParamValueKindOf,
  createQwen3CoderPartialProgressModeOf,
  decodeQwen3CoderParamValueText,
  stableQwen3CoderParamValuePrefix,
} from "../../../core/protocols/qwen3coder/value-decoding";
import { decodeIfFullyXmlEscaped } from "../../../shared/xml-escape";

const tool = (inputSchema: unknown): LanguageModelV4FunctionTool[] => [
  {
    type: "function",
    name: "t",
    inputSchema: inputSchema as LanguageModelV4FunctionTool["inputSchema"],
  },
];

describe("createQwen3CoderParamValueKindOf", () => {
  it.each([
    [{ type: "string" }, "string"],
    [{ type: "integer" }, "string"],
    [{ type: "array", items: { type: "string" } }, "json"],
    [{ type: "object" }, "json"],
    [{ type: ["array", "null"] }, "json"],
    [{ anyOf: [{ type: "string" }, { type: "object" }] }, "json"],
    [{ anyOf: [{ type: "string" }, { type: "null" }] }, "string"],
    [{}, "string"],
  ])("reads a %j property as %s", (propertySchema, kind) => {
    const kindOf = createQwen3CoderParamValueKindOf(
      "t",
      tool({ type: "object", properties: { p: propertySchema } })
    );
    expect(kindOf("p")).toBe(kind);
  });

  it("follows patternProperties and additionalProperties like the coercion", () => {
    const kindOf = createQwen3CoderParamValueKindOf(
      "t",
      tool({
        type: "object",
        properties: { s: { type: "string" } },
        patternProperties: { "^list_": { type: "array" } },
        additionalProperties: { type: "object" },
      })
    );
    expect(kindOf("s")).toBe("string");
    expect(kindOf("list_a")).toBe("json");
    expect(kindOf("other")).toBe("json");
  });

  it("treats a parameter no schema covers as untyped", () => {
    const open = createQwen3CoderParamValueKindOf(
      "t",
      tool({ type: "object" })
    );
    expect(open("p")).toBe("untyped");
    expect(createQwen3CoderParamValueKindOf("missing", tool({}))("p")).toBe(
      "untyped"
    );
    const closed = createQwen3CoderParamValueKindOf(
      "t",
      tool({ type: "object", additionalProperties: false })
    );
    expect(closed("p")).toBe("string");
  });
});

describe("createQwen3CoderPartialProgressModeOf", () => {
  it.each([
    [{ type: "string" }, "string"],
    [{}, "string"],
    [{ type: ["string", "null"] }, "nullable-string"],
    [{ type: "string", nullable: true }, "nullable-string"],
    [{ anyOf: [{ type: "string" }, { type: "null" }] }, "nullable-string"],
    [{ type: "boolean" }, "defer"],
    [{ type: "number" }, "defer"],
    [{ type: "integer" }, "defer"],
    [{ type: "null" }, "defer"],
    [{ type: "array", items: { type: "string" } }, "defer"],
    [{ type: "object" }, "defer"],
    [{ type: "string", enum: ["in progress"] }, "defer"],
    [{ type: "string", const: "fixed" }, "defer"],
    [{ anyOf: [{ type: "number" }, { type: "null" }] }, "defer"],
    [{ anyOf: [{ type: "string", enum: ["a"] }, { type: "null" }] }, "defer"],
  ])("classifies %j as %s", (propertySchema, mode) => {
    const modeOf = createQwen3CoderPartialProgressModeOf(
      "t",
      tool({ type: "object", properties: { p: propertySchema } })
    );
    expect(modeOf("p")).toBe(mode);
  });

  it("handles untyped and boolean additionalProperties", () => {
    expect(
      createQwen3CoderPartialProgressModeOf(
        "t",
        tool({ type: "object", additionalProperties: true })
      )("extra")
    ).toBe("string");
    expect(
      createQwen3CoderPartialProgressModeOf(
        "t",
        tool({ type: "object" })
      )("extra")
    ).toBe("untyped");
  });
});

describe("decodeQwen3CoderParamValueText", () => {
  it("decodes a fully escaped string, never JSON text", () => {
    expect(decodeQwen3CoderParamValueText("string", "a &lt; b")).toBe("a < b");
    expect(decodeQwen3CoderParamValueText("json", '["&quot;"]')).toBe(
      '["&quot;"]'
    );
    expect(decodeQwen3CoderParamValueText("untyped", '["&quot;"]')).toBe(
      '["&quot;"]'
    );
    // Not JSON, so the coercion keeps it a string: decoded.
    expect(decodeQwen3CoderParamValueText("untyped", "{ a &lt; b }")).toBe(
      "{ a < b }"
    );
  });
});

describe("stableQwen3CoderParamValuePrefix", () => {
  it("stops before any `<` that may still start the closing markup", () => {
    expect(stableQwen3CoderParamValuePrefix("i &lt;= 10\n</parameter")).toBe(
      "i "
    );
    expect(stableQwen3CoderParamValuePrefix("i &lt;= 10 <b>")).toBe(
      "i &lt;= 10 <b>"
    );
    expect(stableQwen3CoderParamValuePrefix("x </parameter")).toBe("x ");
    expect(stableQwen3CoderParamValuePrefix("x </para")).toBe("x ");
  });

  it("defers json and potentially structured untyped values until complete", () => {
    expect(stableQwen3CoderParamValuePrefix('["&quot;"]', "json")).toBeNull();
    expect(
      stableQwen3CoderParamValuePrefix('{"q": "&quot;"}', "untyped")
    ).toBeNull();
    expect(
      stableQwen3CoderParamValuePrefix('["&lt;", "&quot;"]', "untyped")
    ).toBeNull();
    expect(stableQwen3CoderParamValuePrefix("  ", "untyped")).toBeNull();
    expect(stableQwen3CoderParamValuePrefix("true", "untyped")).toBeNull();
    expect(stableQwen3CoderParamValuePrefix("42", "untyped")).toBeNull();
    expect(
      stableQwen3CoderParamValuePrefix("for (i = 0; i &lt; n; i++)", "untyped")
    ).toBe("for (i = 0; i ");
  });

  it("never emits text the final value does not start with", () => {
    const values = [
      "for (i = 0; i &lt; n; i++) {}",
      "i &lt;= 10 && x",
      'replace(/&/g, "&amp;")',
      "a &lt; b <c> d",
      "a &lt; b < c",
      "<![CDATA[x &amp; y]]> &lt;",
      "&lt;![CDATA[x]]&gt;",
    ];
    for (const value of values) {
      const final = decodeIfFullyXmlEscaped(value);
      for (let end = 0; end <= value.length; end += 1) {
        const prefix = stableQwen3CoderParamValuePrefix(value.slice(0, end));
        expect(prefix).not.toBeNull();
        expect(final.startsWith(prefix ?? "")).toBe(true);
      }
    }
  });
});
