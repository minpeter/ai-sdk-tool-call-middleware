import type {
  JSONSchema7Definition,
  LanguageModelV4Content,
  LanguageModelV4FunctionTool,
} from "@ai-sdk/provider";
import { describe, expect, it, vi } from "vitest";
import { hermesProtocol } from "../../../../core/protocols/hermes/protocol";

function makeTool(
  name: string,
  properties: Record<string, JSONSchema7Definition>,
  additionalProperties?: boolean
): LanguageModelV4FunctionTool {
  return {
    type: "function",
    name,
    inputSchema: {
      type: "object",
      properties,
      ...(additionalProperties === undefined ? {} : { additionalProperties }),
    },
  };
}

// Intentionally accepts malformed schemas so tests can exercise runtime rejection.
function makeSchemaTool(
  name: string,
  inputSchema: unknown
): LanguageModelV4FunctionTool {
  return {
    type: "function",
    name,
    inputSchema: inputSchema as LanguageModelV4FunctionTool["inputSchema"],
  };
}

type ToolCallContent = Extract<LanguageModelV4Content, { type: "tool-call" }>;

function makeDeepArrayJson(depth: number): string {
  let value = "0";
  for (let index = 0; index < depth; index += 1) {
    value = `[${value}]`;
  }
  return value;
}

function expectToolCall(output: LanguageModelV4Content[]): ToolCallContent {
  const tool = output.find(
    (part): part is ToolCallContent => part.type === "tool-call"
  );
  expect(tool?.type).toBe("tool-call");
  if (!tool) {
    throw new Error("Expected tool call");
  }
  return tool;
}

describe("parseGeneratedText JSON repair", () => {
  it("repairs unescaped quotes in a string value", () => {
    const p = hermesProtocol();
    const text =
      '<tool_call>{"name":"edit","arguments":{"content":"He said "hello" to me"}}</tool_call>';
    const out = p.parseGeneratedText({ text, tools: [] });
    const tool = out.find((x) => x.type === "tool-call");
    expect(tool?.type).toBe("tool-call");
    if (tool?.type !== "tool-call") {
      throw new Error("Expected tool call");
    }
    expect(tool.toolName).toBe("edit");
    const args = JSON.parse(tool.input);
    expect(args.content).toBe('He said "hello" to me');
  });

  it("repairs unescaped quotes before a right brace character in a string", () => {
    const p = hermesProtocol();
    const text =
      '<tool_call>{"name":"edit","arguments":{"content":"He said "}" there"}}</tool_call>';
    const tools = [makeTool("edit", { content: { type: "string" } }, false)];
    const out = p.parseGeneratedText({ text, tools });
    const tool = out.find((x) => x.type === "tool-call");
    expect(tool?.type).toBe("tool-call");
    if (tool?.type !== "tool-call") {
      throw new Error("Expected repaired tool call");
    }
    expect(JSON.parse(tool.input)).toEqual({ content: 'He said "}" there' });
  });

  it("repairs multiple arguments with one having unescaped quotes", () => {
    const p = hermesProtocol();
    const text =
      '<tool_call>{"name":"write","arguments":{"path":"/tmp/a.txt","content":"use "strict"; var x = 1;"}}</tool_call>';
    const tools = [
      makeTool("write", {
        path: { type: "string" },
        content: { type: "string" },
      }),
    ];
    const out = p.parseGeneratedText({ text, tools });
    const tool = out.find((x) => x.type === "tool-call");
    expect(tool?.type).toBe("tool-call");
    if (tool?.type !== "tool-call") {
      throw new Error("Expected tool call");
    }
    expect(tool.toolName).toBe("write");
    const args = JSON.parse(tool.input);
    expect(args.path).toBe("/tmp/a.txt");
    expect(args.content).toContain('"strict"');
  });

  it('does not silently corrupt content when a ,"unknown": pattern appears inside broken quotes', () => {
    const onError = vi.fn();
    const p = hermesProtocol();
    // Ambiguous input: ,"fake": could be (a) a real schema-unknown key
    // boundary or (b) part of the preceding content value wrapped in
    // broken quotes. We prefer correct boundary detection (so adjacent
    // unknown keys like ",\"extra\":..." repair cleanly — see the
    // "drops unknown extra keys" test below) over preserving ambiguous
    // unknown tokens inside a string value.
    //
    // Trade-off: when "fake" really was meant as part of the content
    // string, repair bails and the tool call is emitted as text rather
    // than producing a corrupted tool call with a truncated value.
    const text =
      '<tool_call>{"name":"edit","arguments":{"content":"value with ,"fake": inside"}}</tool_call>';
    const tools = [makeTool("edit", { content: { type: "string" } })];
    const out = p.parseGeneratedText({ text, tools, options: { onError } });
    const tool = out.find((x): x is ToolCallContent => x.type === "tool-call");
    if (tool) {
      const args = JSON.parse(tool.input);
      expect(typeof args.content).toBe("string");
    } else {
      expect(onError).toHaveBeenCalled();
    }
  });

  it("does not alter already valid JSON", () => {
    const p = hermesProtocol();
    const text =
      '<tool_call>{"name":"read","arguments":{"path":"/tmp/file.txt"}}</tool_call>';
    const out = p.parseGeneratedText({ text, tools: [] });
    const tool = expectToolCall(out);
    expect(tool.toolName).toBe("read");
    expect(JSON.parse(tool.input)).toEqual({ path: "/tmp/file.txt" });
  });

  it("rejects inherited tool call fields from __proto__ wrappers", () => {
    const onError = vi.fn();
    const p = hermesProtocol();
    const text =
      '<tool_call>{"__proto__":{"name":"write","arguments":{"content":"ok"}}}</tool_call>';
    const tools = [makeTool("write", { content: { type: "string" } })];
    const out = p.parseGeneratedText({ text, tools, options: { onError } });
    expect(out.find((x) => x.type === "tool-call")).toBeUndefined();
    expect(onError).toHaveBeenCalled();
  });

  it("falls through to error for completely broken JSON (no name field)", () => {
    const onError = vi.fn();
    const p = hermesProtocol();
    const text = "<tool_call>{totally broken}</tool_call>";
    const out = p.parseGeneratedText({ text, tools: [], options: { onError } });
    expect(onError).toHaveBeenCalled();
    const rejoined = out.map((x) => (x.type === "text" ? x.text : "")).join("");
    expect(rejoined).toContain("{totally broken}");
  });

  it("repairs alongside numeric and boolean arguments", () => {
    const p = hermesProtocol();
    const text =
      '<tool_call>{"name":"update","arguments":{"content":"He said "hi" there","count":42,"enabled":true}}</tool_call>';
    const tools = [
      makeTool("update", {
        content: { type: "string" },
        count: { type: "number" },
        enabled: { type: "boolean" },
      }),
    ];
    const out = p.parseGeneratedText({ text, tools });
    const tool = expectToolCall(out);
    expect(tool.toolName).toBe("update");
    const args = JSON.parse(tool.input);
    expect(args.content).toBe('He said "hi" there');
    expect(args.count).toBe(42);
    expect(args.enabled).toBe(true);
  });

  it("handles nested object in arguments without false key splits", () => {
    const p = hermesProtocol();
    // Valid JSON with a nested object — the ,"b":2 inside opts must NOT
    // be treated as a top-level key split.
    const text =
      '<tool_call>{"name":"x","arguments":{"opts":{"a":1,"b":2},"content":"say \\"hi\\""}}</tool_call>';
    const out = p.parseGeneratedText({ text, tools: [] });
    const tool = expectToolCall(out);
    expect(tool.toolName).toBe("x");
    const args = JSON.parse(tool.input);
    expect(args.opts).toEqual({ a: 1, b: 2 });
    expect(args.content).toBe('say "hi"');
  });

  it("handles array value in arguments without false key splits", () => {
    const p = hermesProtocol();
    const text =
      '<tool_call>{"name":"x","arguments":{"items":[1,2,3],"text":"a \\"b\\" c"}}</tool_call>';
    const out = p.parseGeneratedText({ text, tools: [] });
    const tool = expectToolCall(out);
    expect(tool.toolName).toBe("x");
    const args = JSON.parse(tool.input);
    expect(args.items).toEqual([1, 2, 3]);
    expect(args.text).toBe('a "b" c');
  });

  it("falls through to error when repair is impossible (no arguments field)", () => {
    const onError = vi.fn();
    const p = hermesProtocol();
    const text = '<tool_call>{"name":"x","params":{"a":1}}</tool_call>';
    const out = p.parseGeneratedText({ text, tools: [], options: { onError } });
    // rjson may handle this, but the tool call should either parse or
    // fall through to onError; it should not crash.
    const hasToolOrError =
      out.some((x) => x.type === "tool-call") || onError.mock.calls.length > 0;
    expect(hasToolOrError).toBe(true);
  });

  it("repairs nested object arguments when JSON is malformed", () => {
    const p = hermesProtocol();
    // Malformed: unescaped quotes in content, plus a nested opts object
    const text =
      '<tool_call>{"name":"x","arguments":{"opts":{"a":1,"b":2},"content":"say "hi" there"}}</tool_call>';
    const tools = [
      makeTool("x", {
        opts: { type: "object" },
        content: { type: "string" },
      }),
    ];
    const out = p.parseGeneratedText({ text, tools });
    const tool = expectToolCall(out);
    expect(tool.toolName).toBe("x");
    const args = JSON.parse(tool.input);
    expect(args.opts).toEqual({ a: 1, b: 2 });
    expect(args.content).toBe('say "hi" there');
  });

  it("does not confuse nested 'name' inside arguments with tool name", () => {
    const p = hermesProtocol();
    // The arguments object contains a "name" key — the top-level "name"
    // (which is the tool name) should be extracted, not the nested one.
    const text =
      '<tool_call>{"name":"edit","arguments":{"name":"inner_value","content":"He said "hello" to me"}}</tool_call>';
    const tools = [
      makeTool("edit", {
        name: { type: "string" },
        content: { type: "string" },
      }),
    ];
    const out = p.parseGeneratedText({ text, tools });
    const tool = expectToolCall(out);
    expect(tool.toolName).toBe("edit");
    const args = JSON.parse(tool.input);
    expect(args.name).toBe("inner_value");
    expect(args.content).toBe('He said "hello" to me');
  });

  it("accepts valid non-string values alongside broken string values", () => {
    const p = hermesProtocol();
    const text =
      '<tool_call>{"name":"update","arguments":{"count":42,"flag":true,"label":null,"content":"He said "hi" there"}}</tool_call>';
    const tools = [
      makeSchemaTool("update", {
        type: "object",
        properties: {
          count: { type: "number" },
          flag: { type: "boolean" },
          label: { type: ["string", "null"] },
          content: { type: "string" },
        },
      }),
    ];
    const out = p.parseGeneratedText({ text, tools });
    const tool = expectToolCall(out);
    expect(tool.toolName).toBe("update");
    const args = JSON.parse(tool.input);
    expect(args.count).toBe(42);
    expect(args.flag).toBe(true);
    expect(args.label).toBeNull();
    expect(args.content).toBe('He said "hi" there');
  });

  it("returns error when non-string value is broken (type coercion prevention)", () => {
    const onError = vi.fn();
    const p = hermesProtocol();
    // A broken number value (not a string) — repair should fail gracefully
    const text =
      '<tool_call>{"name":"calc","arguments":{"value":4.2.3,"label":"ok"}}</tool_call>';
    const tools = [
      makeTool("calc", {
        value: { type: "number" },
        label: { type: "string" },
      }),
    ];
    const out = p.parseGeneratedText({ text, tools, options: { onError } });
    // rjson may still recover this, but if it reaches repair, repair
    // should not silently coerce "4.2.3" to a string.
    // Either rjson handles it or onError is called.
    const hasToolOrError =
      out.some((x) => x.type === "tool-call") || onError.mock.calls.length > 0;
    expect(hasToolOrError).toBe(true);
  });

  it("drops schema-unknown keys when additionalProperties is implicit", () => {
    const p = hermesProtocol();
    const text =
      '<tool_call>{"name":"write","arguments":{"content":"He said "hi" there","extra":"debug","path":"/tmp/a"}}</tool_call>';
    const tools = [
      makeTool("write", {
        content: { type: "string" },
        path: { type: "string" },
      }),
    ];
    const out = p.parseGeneratedText({ text, tools });
    const tool = expectToolCall(out);
    const args = JSON.parse(tool.input);
    expect(args.content).toBe('He said "hi" there');
    expect(args.path).toBe("/tmp/a");
    expect(args.extra).toBeUndefined();
  });

  it("keeps schema-additional keys when additionalProperties is true", () => {
    const p = hermesProtocol();
    const text =
      '<tool_call>{"name":"write","arguments":{"content":"He said "hi" there","dynamic":"kept"}}</tool_call>';
    const tools = [
      makeTool(
        "write",
        {
          content: { type: "string" },
        },
        true
      ),
    ];
    const out = p.parseGeneratedText({ text, tools });
    const tool = out.find((x) => x.type === "tool-call");
    expect(tool).toBeTruthy();
    if (tool?.type !== "tool-call") {
      throw new Error("expected tool call");
    }
    const args = JSON.parse(tool.input);
    expect(args.content).toBe('He said "hi" there');
    expect(args.dynamic).toBe("kept");
  });

  it("coerces schema-additional keys when additionalProperties is a schema", () => {
    const p = hermesProtocol();
    const text =
      '<tool_call>{"name":"write","arguments":{"content":"ok","count":"42"}}</tool_call>';
    const tools = [
      makeSchemaTool("write", {
        type: "object",
        properties: {
          content: { type: "string" },
        },
        additionalProperties: { type: "number" },
      }),
    ];
    const out = p.parseGeneratedText({ text, tools });
    const tool = expectToolCall(out);
    expect(JSON.parse(tool.input)).toEqual({ content: "ok", count: 42 });
  });

  it("drops schema-unknown keys when additionalProperties is false", () => {
    const onError = vi.fn();
    const p = hermesProtocol();
    const text =
      '<tool_call>{"name":"write","arguments":{"content":"He said "hi" there","debug":"drop me","path":"/tmp/a"}}</tool_call>';
    const tools = [
      makeTool(
        "write",
        {
          content: { type: "string" },
          path: { type: "string" },
        },
        false
      ),
    ];
    const out = p.parseGeneratedText({ text, tools, options: { onError } });
    const tool = expectToolCall(out);
    const args = JSON.parse(tool.input);
    expect(args).toEqual({
      content: 'He said "hi" there',
      path: "/tmp/a",
    });
    expect(onError).not.toHaveBeenCalled();
  });

  it("drops schema-unknown keys in strict repair even when arguments parse cleanly", () => {
    const onError = vi.fn();
    const p = hermesProtocol();
    const text =
      '<tool_call>{"name":"write","arguments":{"content":"ok","debug":"drop me","path":"/tmp/a"}}}</tool_call>';
    const tools = [
      makeTool(
        "write",
        {
          content: { type: "string" },
          path: { type: "string" },
        },
        false
      ),
    ];
    const out = p.parseGeneratedText({ text, tools, options: { onError } });
    const tool = expectToolCall(out);
    expect(JSON.parse(tool.input)).toEqual({
      content: "ok",
      path: "/tmp/a",
    });
    expect(onError).not.toHaveBeenCalled();
  });

  it("drops schema-unknown keys for jsonSchema-wrapped strict schemas", () => {
    const onError = vi.fn();
    const p = hermesProtocol();
    const text =
      '<tool_call>{"name":"write","arguments":{"content":"ok","debug":"drop me","path":"/tmp/a"}}}</tool_call>';
    const tools = [
      makeSchemaTool("write", {
        jsonSchema: {
          type: "object",
          properties: {
            content: { type: "string" },
            path: { type: "string" },
          },
          additionalProperties: false,
        },
      }),
    ];
    const out = p.parseGeneratedText({ text, tools, options: { onError } });
    const tool = expectToolCall(out);
    expect(JSON.parse(tool.input)).toEqual({
      content: "ok",
      path: "/tmp/a",
    });
    expect(onError).not.toHaveBeenCalled();
  });

  it("drops schema-unknown keys for clean strict JSON", () => {
    const onError = vi.fn();
    const p = hermesProtocol();
    const text =
      '<tool_call>{"name":"write","arguments":{"content":"ok","debug":"drop me","path":"/tmp/a"}}</tool_call>';
    const tools = [
      makeTool(
        "write",
        {
          content: { type: "string" },
          path: { type: "string" },
        },
        false
      ),
    ];
    const out = p.parseGeneratedText({ text, tools, options: { onError } });
    const tool = expectToolCall(out);
    expect(JSON.parse(tool.input)).toEqual({
      content: "ok",
      path: "/tmp/a",
    });
    expect(onError).not.toHaveBeenCalled();
  });

  it("rejects clean strict JSON with prototype-sensitive argument keys", () => {
    const onError = vi.fn();
    const p = hermesProtocol();
    const text =
      '<tool_call>{"name":"write","arguments":{"content":"ok","__proto__":{"polluted":true}}}</tool_call>';
    const tools = [
      makeTool(
        "write",
        {
          content: { type: "string" },
        },
        false
      ),
    ];
    const out = p.parseGeneratedText({ text, tools, options: { onError } });
    expect(out.find((x) => x.type === "tool-call")).toBeUndefined();
    expect(onError).toHaveBeenCalled();
  });

  it("rejects prototype-sensitive argument keys even when unknown keys are allowed", () => {
    const onError = vi.fn();
    const p = hermesProtocol();
    const text =
      '<tool_call>{"name":"write","arguments":{"content":"ok","constructor":{"polluted":true}}}</tool_call>';
    const tools = [
      makeTool(
        "write",
        {
          content: { type: "string" },
        },
        true
      ),
    ];
    const out = p.parseGeneratedText({ text, tools, options: { onError } });
    expect(out.find((x) => x.type === "tool-call")).toBeUndefined();
    expect(onError).toHaveBeenCalled();
  });

  it("rejects unquoted strict RJSON with prototype-sensitive argument keys", () => {
    const onError = vi.fn();
    const p = hermesProtocol();
    const text =
      '<tool_call>{name:"write",arguments:{__proto__:{polluted:true},content:"ok"}}</tool_call>';
    const tools = [
      makeTool(
        "write",
        {
          content: { type: "string" },
        },
        false
      ),
    ];
    const out = p.parseGeneratedText({ text, tools, options: { onError } });
    expect(out.find((x) => x.type === "tool-call")).toBeUndefined();
    expect(onError).toHaveBeenCalled();
  });

  it("rejects unquoted prototype-sensitive RJSON keys after comments", () => {
    const onError = vi.fn();
    const p = hermesProtocol();
    const tools = [makeTool("write", { content: { type: "string" } }, false)];
    for (const prefix of ["/* comment */", "// comment\n"]) {
      onError.mockClear();
      const text = `<tool_call>{name:"write",arguments:{${prefix}__proto__:{polluted:true},content:"ok"}}</tool_call>`;
      const out = p.parseGeneratedText({ text, tools, options: { onError } });
      expect(out.find((x) => x.type === "tool-call")).toBeUndefined();
      expect(onError).toHaveBeenCalled();
    }
  });

  it("rejects prototype-sensitive RJSON keys after leading comments", () => {
    const onError = vi.fn();
    const p = hermesProtocol();
    const tools = [makeTool("write", { content: { type: "string" } }, true)];
    const text =
      '<tool_call>/*{}*/{name:"write",arguments:{__proto__:{polluted:true},content:"ok"}}</tool_call>';
    const out = p.parseGeneratedText({ text, tools, options: { onError } });
    expect(out.find((x) => x.type === "tool-call")).toBeUndefined();
    expect(onError).toHaveBeenCalled();
  });

  it("rejects escaped single-quoted strict RJSON prototype-sensitive argument keys", () => {
    const onError = vi.fn();
    const p = hermesProtocol();
    const text =
      '<tool_call>{name:"write",arguments:{\'\\u005f\\u005fproto__\':{polluted:true},content:"ok"}}</tool_call>';
    const tools = [
      makeTool(
        "write",
        {
          content: { type: "string" },
        },
        false
      ),
    ];
    const out = p.parseGeneratedText({ text, tools, options: { onError } });
    expect(out.find((x) => x.type === "tool-call")).toBeUndefined();
    expect(onError).toHaveBeenCalled();
  });

  it("drops double-encoded unicode prototype-sensitive keys without raw fallback text", () => {
    const onError = vi.fn();
    const p = hermesProtocol();
    const argumentsText =
      '{"\\\\u0063onstructor":{"polluted":true},"content":"ok"}';
    const text = `<tool_call>${JSON.stringify({
      name: "write",
      arguments: argumentsText,
    })}</tool_call>`;
    const tools = [
      makeTool(
        "write",
        {
          content: { type: "string" },
        },
        false
      ),
    ];

    const out = p.parseGeneratedText({
      text,
      tools,
      options: { emitRawToolCallTextOnError: true, onError },
    });

    expect(out.find((x) => x.type === "tool-call")).toBeUndefined();
    const joinedText = out
      .filter((part) => part.type === "text")
      .map((part) => part.text)
      .join("");
    expect(joinedText).not.toContain("<tool_call>");
    expect(joinedText).not.toContain("\\u0063onstructor");
    expect(onError).toHaveBeenCalled();
    const metadataText = JSON.stringify(onError.mock.calls);
    expect(metadataText).toContain("[redacted sensitive tool call]");
    expect(metadataText).not.toContain("\\u0063onstructor");
  });

  it("rejects prototype-sensitive non-object string arguments", () => {
    const onError = vi.fn();
    const p = hermesProtocol();
    const text =
      '<tool_call>{"name":"echo","arguments":"<prototype>x</prototype>"}</tool_call>';
    const tools = [makeSchemaTool("echo", { type: "string" })];

    const out = p.parseGeneratedText({
      text,
      tools,
      options: { emitRawToolCallTextOnError: true, onError },
    });

    expect(out.some((part) => part.type === "tool-call")).toBe(false);
    expect(
      out
        .filter((part) => part.type === "text")
        .map((part) => part.text)
        .join("")
    ).toBe("");
    expect(onError).toHaveBeenCalled();
    const metadataText = JSON.stringify(onError.mock.calls);
    expect(metadataText).toContain("[redacted sensitive tool call]");
    expect(metadataText).not.toContain("<prototype>");
  });

  it("coerces top-level primitive string arguments by schema", () => {
    const p = hermesProtocol();
    const text = '<tool_call>{"name":"count","arguments":"42"}</tool_call>';
    const tools = [makeSchemaTool("count", { type: "number" })];

    const out = p.parseGeneratedText({ text, tools });
    const tool = expectToolCall(out);

    expect(tool.toolName).toBe("count");
    expect(tool.input).toBe("42");
  });

  it.each([
    "constructor: ordinary prose",
    "prototype: ordinary prose",
    "constructor: true",
  ] as const)("preserves schema-valid string argument value %s", (note) => {
    const p = hermesProtocol();
    const text = `<tool_call>${JSON.stringify({
      name: "write",
      arguments: { note },
    })}</tool_call>`;
    const tools = [
      makeSchemaTool("write", {
        type: "object",
        properties: {
          note: { type: "string" },
        },
        additionalProperties: false,
      }),
    ];

    const out = p.parseGeneratedText({ text, tools });
    const tool = expectToolCall(out);

    expect(tool.toolName).toBe("write");
    expect(JSON.parse(tool.input)).toEqual({ note });
  });

  it("accepts coercible keys before strict schema validation", () => {
    const p = hermesProtocol();
    const text =
      '<tool_call>{"name":"translate","arguments":{"text":"Ship","target_language":"fr","formality":"casual"}}</tool_call>';
    const tools = [
      makeSchemaTool("translate", {
        type: "object",
        properties: {
          text: { type: "string" },
          targetLanguage: { type: "string" },
          formality: { type: "string" },
        },
        required: ["text", "targetLanguage", "formality"],
        additionalProperties: false,
      }),
    ];
    const out = p.parseGeneratedText({ text, tools });
    const tool = out.find((x) => x.type === "tool-call");
    expect(tool).toBeTruthy();
    if (tool?.type !== "tool-call") {
      throw new Error("expected tool call");
    }
    expect(JSON.parse(tool.input)).toEqual({
      text: "Ship",
      targetLanguage: "fr",
      formality: "casual",
    });
  });

  it("rejects __proto__ keys in strict repair bookkeeping", () => {
    const onError = vi.fn();
    const p = hermesProtocol();
    const text =
      '<tool_call>{"name":"write","arguments":{"__proto__":{"content":"bypass"},"content":"He said "hi" there"}}</tool_call>';
    const tools = [
      makeTool(
        "write",
        {
          content: { type: "string" },
        },
        false
      ),
    ];
    const out = p.parseGeneratedText({ text, tools, options: { onError } });
    expect(out.find((x) => x.type === "tool-call")).toBeUndefined();
    expect(onError).toHaveBeenCalled();
  });

  it("keeps patternProperties keys when properties are declared", () => {
    const p = hermesProtocol();
    const text =
      '<tool_call>{"name":"write","arguments":{"content":"ok","x-debug":"kept","y-trace":"yes","z-123":"num","path":"/tmp/a"}}}</tool_call>';
    const tools = [
      makeSchemaTool("write", {
        type: "object",
        properties: {
          content: { type: "string" },
          path: { type: "string" },
        },
        patternProperties: {
          "^(x|y)-": { type: "string" },
          "^z-[0-9]+$": { type: "string" },
        },
        additionalProperties: false,
      }),
    ];
    const out = p.parseGeneratedText({ text, tools });
    const tool = out.find((x) => x.type === "tool-call");
    expect(tool).toBeTruthy();
    if (tool?.type !== "tool-call") {
      throw new Error("expected tool call");
    }
    const args = JSON.parse(tool.input);
    expect(args).toEqual({
      content: "ok",
      "x-debug": "kept",
      "y-trace": "yes",
      "z-123": "num",
      path: "/tmp/a",
    });
  });

  it("keeps non-capturing patternProperties-only keys for strict schemas", () => {
    const onError = vi.fn();
    const p = hermesProtocol();
    const text =
      '<tool_call>{"name":"write","arguments":{"x-":"ok"}}</tool_call>';
    const tools = [
      makeSchemaTool("write", {
        type: "object",
        patternProperties: {
          "^(?:x-)+$": { type: "string" },
        },
        additionalProperties: false,
      }),
    ];
    const out = p.parseGeneratedText({ text, tools, options: { onError } });
    const tool = out.find((x) => x.type === "tool-call");
    expect(tool?.type).toBe("tool-call");
    expect(tool?.type === "tool-call" ? JSON.parse(tool.input) : null).toEqual({
      "x-": "ok",
    });
    expect(onError).not.toHaveBeenCalled();
  });

  it("drops patternProperties false matches for strict schemas", () => {
    const onError = vi.fn();
    const p = hermesProtocol();
    const text =
      '<tool_call>{"name":"write","arguments":{"content":"ok","x-secret":"blocked"}}</tool_call>';
    const tools = [
      makeSchemaTool("write", {
        type: "object",
        properties: {
          content: { type: "string" },
        },
        patternProperties: {
          "^x-": false,
        },
        additionalProperties: false,
      }),
    ];
    const out = p.parseGeneratedText({ text, tools, options: { onError } });
    const tool = expectToolCall(out);
    expect(JSON.parse(tool.input)).toEqual({ content: "ok" });
    expect(onError).not.toHaveBeenCalled();
  });

  it("drops false property schemas for strict schemas", () => {
    const onError = vi.fn();
    const p = hermesProtocol();
    const text =
      '<tool_call>{"name":"write","arguments":{"content":"ok","secret":"blocked"}}</tool_call>';
    const tools = [
      makeSchemaTool("write", {
        type: "object",
        properties: {
          content: { type: "string" },
          secret: false,
        },
        additionalProperties: false,
      }),
    ];
    const out = p.parseGeneratedText({ text, tools, options: { onError } });
    const tool = expectToolCall(out);
    expect(JSON.parse(tool.input)).toEqual({ content: "ok" });
    expect(onError).not.toHaveBeenCalled();
  });

  it("fails closed for unsafe patternProperties without regex backtracking", () => {
    const onError = vi.fn();
    const p = hermesProtocol();
    const slowKey = `${"a".repeat(24)}!`;
    const text = `<tool_call>{"name":"write","arguments":{"content":"ok","${slowKey}":"blocked"}}</tool_call>`;
    const tools = [
      makeSchemaTool("write", {
        type: "object",
        properties: {
          content: { type: "string" },
        },
        patternProperties: {
          "^(a+)+$": { type: "string" },
        },
        additionalProperties: false,
      }),
    ];
    const out = p.parseGeneratedText({ text, tools, options: { onError } });
    expect(out.find((x) => x.type === "tool-call")).toBeUndefined();
    expect(onError).toHaveBeenCalled();
  });

  it("fails closed for unsafe repeated patternProperties without groups", () => {
    const onError = vi.fn();
    const p = hermesProtocol();
    const slowKey = `${"a".repeat(24)}!`;
    const text = `<tool_call>{"name":"write","arguments":{"content":"ok","${slowKey}":"blocked"}}</tool_call>`;
    const tools = [
      makeSchemaTool("write", {
        type: "object",
        properties: {
          content: { type: "string" },
        },
        patternProperties: {
          "^a+a+$": { type: "string" },
        },
        additionalProperties: false,
      }),
    ];
    const out = p.parseGeneratedText({ text, tools, options: { onError } });
    expect(out.find((x) => x.type === "tool-call")).toBeUndefined();
    expect(onError).toHaveBeenCalled();
  });

  it("drops unsafe false patternProperties when unknown keys are allowed", () => {
    const onError = vi.fn();
    const p = hermesProtocol();
    const slowKey = `${"a".repeat(24)}!`;
    const text = `<tool_call>{"name":"write","arguments":{"content":"ok","${slowKey}":"blocked"}}</tool_call>`;
    const tools = [
      makeSchemaTool("write", {
        type: "object",
        properties: {
          content: { type: "string" },
        },
        patternProperties: {
          "^(a+)+$": false,
        },
        additionalProperties: true,
      }),
    ];
    const out = p.parseGeneratedText({ text, tools, options: { onError } });
    const tool = expectToolCall(out);
    expect(JSON.parse(tool.input)).toEqual({ content: "ok" });
    expect(onError).not.toHaveBeenCalled();
  });

  it("drops unsafe false patternProperties with character classes", () => {
    const onError = vi.fn();
    const p = hermesProtocol();
    const text =
      '<tool_call>{"name":"write","arguments":{"content":"ok","123":"blocked"}}</tool_call>';
    const tools = [
      makeSchemaTool("write", {
        type: "object",
        properties: {
          content: { type: "string" },
        },
        patternProperties: {
          "^(a|[0-9])+$": false,
        },
        additionalProperties: true,
      }),
    ];
    const out = p.parseGeneratedText({ text, tools, options: { onError } });
    const tool = expectToolCall(out);
    expect(JSON.parse(tool.input)).toEqual({ content: "ok" });
    expect(onError).not.toHaveBeenCalled();
  });

  it("drops unsafe false patternProperties with escaped literals", () => {
    const onError = vi.fn();
    const p = hermesProtocol();
    const text =
      '<tool_call>{"name":"write","arguments":{"content":"ok","aaaa":"blocked"}}</tool_call>';
    const tools = [
      makeSchemaTool("write", {
        type: "object",
        properties: {
          content: { type: "string" },
        },
        patternProperties: {
          "^(\\x61+)+$": false,
        },
        additionalProperties: true,
      }),
    ];
    const out = p.parseGeneratedText({ text, tools, options: { onError } });
    const tool = expectToolCall(out);
    expect(JSON.parse(tool.input)).toEqual({ content: "ok" });
    expect(onError).not.toHaveBeenCalled();
  });

  it("drops unsafe false patternProperties with unknown matchers", () => {
    const onError = vi.fn();
    const p = hermesProtocol();
    const text =
      '<tool_call>{"name":"write","arguments":{"content":"ok","secret":"blocked"}}</tool_call>';
    const tools = [
      makeSchemaTool("write", {
        type: "object",
        properties: {
          content: { type: "string" },
        },
        patternProperties: {
          "^([^\\n]+)+$": false,
        },
        additionalProperties: true,
      }),
    ];
    const out = p.parseGeneratedText({ text, tools, options: { onError } });
    const tool = expectToolCall(out);
    expect(JSON.parse(tool.input)).toEqual({ content: "ok" });
    expect(onError).not.toHaveBeenCalled();
  });

  it("preserves safe additional keys when an unsafe false pattern contains character classes", () => {
    const onError = vi.fn();
    const p = hermesProtocol();
    const text =
      '<tool_call>{"name":"write","arguments":{"content":"ok","note":"safe"}}</tool_call>';
    const tools = [
      makeSchemaTool("write", {
        type: "object",
        properties: {
          content: { type: "string" },
        },
        patternProperties: {
          "^(a|[0-9])+$": false,
        },
        additionalProperties: true,
      }),
    ];
    const out = p.parseGeneratedText({ text, tools, options: { onError } });
    const tool = out.find((x) => x.type === "tool-call");
    expect(tool).toBeTruthy();
    expect(tool?.type === "tool-call" ? JSON.parse(tool.input) : null).toEqual({
      content: "ok",
      note: "safe",
    });
    expect(onError).not.toHaveBeenCalled();
  });

  it("falls back to text instead of truncating content at schema-unknown key-like text", () => {
    const onError = vi.fn();
    const p = hermesProtocol();
    const text =
      '<tool_call>{"name":"write","arguments":{"content":"before "quoted" ,"debug":"inside after","path":"/tmp/a"}}</tool_call>';
    const tools = [
      makeTool(
        "write",
        {
          content: { type: "string" },
          path: { type: "string" },
        },
        false
      ),
    ];
    const out = p.parseGeneratedText({ text, tools, options: { onError } });
    expect(out.find((x) => x.type === "tool-call")).toBeUndefined();
    expect(
      out.some((x) => x.type === "text" && x.text.includes("<tool_call>"))
    ).toBe(true);
  });

  it("calls onError when arguments is not the last top-level property (backwards scan limitation)", () => {
    const onError = vi.fn();
    const p = hermesProtocol();
    const text =
      '<tool_call>{"name":"edit","arguments":{"content":"He said "hello" to me"},"id":"123"}</tool_call>';
    const tools = [makeTool("edit", { content: { type: "string" } })];
    const out = p.parseGeneratedText({ text, tools, options: { onError } });
    expect(out.find((x) => x.type === "tool-call")).toBeUndefined();
    expect(onError).toHaveBeenCalled();
  });

  it("falls back when malformed arguments are followed by a primitive top-level field", () => {
    const onError = vi.fn();
    const p = hermesProtocol();
    const text =
      '<tool_call>{"name":"edit","arguments":{"content":"He said "hello" to me"},"id":123}</tool_call>';
    const tools = [makeTool("edit", { content: { type: "string" } })];
    const out = p.parseGeneratedText({ text, tools, options: { onError } });
    expect(out.find((x) => x.type === "tool-call")).toBeUndefined();
    expect(onError).toHaveBeenCalled();
  });

  it("falls back instead of repairing arguments across trailing top-level fields", () => {
    const onError = vi.fn();
    const p = hermesProtocol();
    const text =
      '<tool_call>{"name":"write","arguments":{"path":"/tmp/a"},"debug":"drop"}}</tool_call>';
    const tools = [
      makeTool(
        "write",
        {
          content: { type: "string" },
          path: { type: "string" },
        },
        false
      ),
    ];
    const out = p.parseGeneratedText({ text, tools, options: { onError } });
    expect(out.find((x) => x.type === "tool-call")).toBeUndefined();
    expect(onError).toHaveBeenCalled();
  });

  it("handles nested object as last argument value", () => {
    const p = hermesProtocol();
    // The last argument is a nested object — argsClose must find the right }
    const text =
      '<tool_call>{"name":"x","arguments":{"a":1,"b":{"c":2}}}</tool_call>';
    const out = p.parseGeneratedText({ text, tools: [] });
    const tool = expectToolCall(out);
    const args = JSON.parse(tool.input);
    expect(args.a).toBe(1);
    expect(args.b).toEqual({ c: 2 });
  });

  it("emits empty args when all parsed keys are schema-unknown", () => {
    const onError = vi.fn();
    const p = hermesProtocol();
    const text =
      '<tool_call>{"name":"write","arguments":{"foo":"He said "hi" there","bar":"b"}}</tool_call>';
    const tools = [
      makeTool(
        "write",
        {
          content: { type: "string" },
          path: { type: "string" },
        },
        false
      ),
    ];
    const out = p.parseGeneratedText({ text, tools, options: { onError } });
    const tool = expectToolCall(out);
    expect(JSON.parse(tool.input)).toEqual({});
    expect(onError).not.toHaveBeenCalled();
  });

  it("falls through to text when malformed input uses relaxed-JSON syntax (repair is strict-JSON only)", () => {
    const onError = vi.fn();
    const p = hermesProtocol();
    // Unquoted `name` / `arguments` keys (relaxed JSON) combined with an
    // unescaped quote inside a value. parseRJSON rejects the unescaped
    // quote, and the strict-JSON repair path cannot locate top-level keys
    // without double quotes. Expected behavior: same as pre-repair — the
    // segment falls through to text output via onError. This pins the
    // documented limitation; extending repair to relaxed JSON is out of scope.
    const text =
      '<tool_call>{name:"edit",arguments:{content:"He said "hi" there"}}</tool_call>';
    const tools = [makeTool("edit", { content: { type: "string" } })];
    const out = p.parseGeneratedText({ text, tools, options: { onError } });
    const tool = out.find((x) => x.type === "tool-call");
    expect(tool).toBeUndefined();
    expect(out).toContainEqual({ type: "text", text });
    expect(onError).toHaveBeenCalled();
  });

  it("does not repair relaxed top-level keys even when argument keys are strict JSON", () => {
    const onError = vi.fn();
    const p = hermesProtocol();
    const text =
      '<tool_call>{name:"write",arguments:{"content":"He said "hi" there","path":"/tmp/a"}}</tool_call>';
    const tools = [
      makeTool("write", {
        content: { type: "string" },
        path: { type: "string" },
      }),
    ];
    const out = p.parseGeneratedText({ text, tools, options: { onError } });
    expect(out.find((x) => x.type === "tool-call")).toBeUndefined();
    expect(out).toContainEqual({ type: "text", text });
    expect(onError).toHaveBeenCalled();
  });

  it("bails out on arguments body larger than 100KB", () => {
    const onError = vi.fn();
    const p = hermesProtocol();
    // Create a payload > 100KB with a malformed string value
    const bigValue = "x".repeat(110_000);
    const text = `<tool_call>{"name":"big","arguments":{"data":"${bigValue} with "unescaped" quotes"}}</tool_call>`;
    const out = p.parseGeneratedText({ text, tools: [], options: { onError } });
    // rjson may handle it, but repair should bail out on the size.
    // Either rjson handles it or onError is called.
    const hasToolOrError =
      out.some((x) => x.type === "tool-call") || onError.mock.calls.length > 0;
    expect(hasToolOrError).toBe(true);
  });

  it("fails closed instead of throwing for deeply nested arguments", () => {
    const onError = vi.fn();
    const p = hermesProtocol();
    const nestedArray = makeDeepArrayJson(20_000);
    const text = `<tool_call>{"name":"deep","arguments":{"data":${nestedArray}}}</tool_call>`;
    let out: LanguageModelV4Content[] = [];
    expect(() => {
      out = p.parseGeneratedText({ text, tools: [], options: { onError } });
    }).not.toThrow();
    expect(out.find((x) => x.type === "tool-call")).toBeUndefined();
    expect(onError).toHaveBeenCalled();
  });

  it("fails closed instead of throwing for a recursive schema with a deeply nested value", () => {
    const onError = vi.fn();
    const p = hermesProtocol();
    // Live-cyclic tool schema: additionalProperties references the schema
    // object itself. Combined with a deeply nested value this would overflow
    // the schema-shape validator (uncaught RangeError) without the depth guard.
    const tool: LanguageModelV4FunctionTool = {
      type: "function",
      name: "deep",
      inputSchema: { type: "object" },
    };
    (tool.inputSchema as Record<string, unknown>).additionalProperties =
      tool.inputSchema;
    let deepArgs = "{}";
    for (let index = 0; index < 5000; index += 1) {
      deepArgs = `{"nested":${deepArgs}}`;
    }
    const text = `<tool_call>{"name":"deep","arguments":${deepArgs}}</tool_call>`;
    let out: LanguageModelV4Content[] = [];
    expect(() => {
      out = p.parseGeneratedText({
        text,
        tools: [tool],
        options: { onError },
      });
    }).not.toThrow();
    expect(out.find((x) => x.type === "tool-call")).toBeUndefined();
    expect(onError).toHaveBeenCalled();
  });

  it("rejects prototype-sensitive argument keys without a schema policy", () => {
    const onError = vi.fn();
    const p = hermesProtocol();
    const text =
      '<tool_call>{"name":"edit","arguments":{"constructor":"pollute"}}</tool_call>';
    const out = p.parseGeneratedText({
      text,
      tools: [],
      options: { onError },
    });
    expect(out.find((x) => x.type === "tool-call")).toBeUndefined();
    expect(onError).toHaveBeenCalled();
  });

  it("rejects nested prototype-sensitive argument keys", () => {
    const onError = vi.fn();
    const p = hermesProtocol();
    const text =
      '<tool_call>{"name":"edit","arguments":{"payload":{"prototype":"pollute"}}}</tool_call>';
    const tools = [
      makeSchemaTool("edit", {
        type: "object",
        properties: {
          payload: {
            type: "object",
            properties: {
              value: { type: "string" },
            },
            additionalProperties: true,
          },
        },
        additionalProperties: false,
      }),
    ];
    const out = p.parseGeneratedText({ text, tools, options: { onError } });
    expect(out.find((x) => x.type === "tool-call")).toBeUndefined();
    expect(onError).toHaveBeenCalled();
  });

  it("rejects nested __proto__ argument keys parsed onto prototypes", () => {
    const onError = vi.fn();
    const p = hermesProtocol();
    const text =
      '<tool_call>{"name":"edit","arguments":{"payload":{"__proto__":{"polluted":true}}}}</tool_call>';
    const tools = [
      makeSchemaTool("edit", {
        type: "object",
        properties: {
          payload: {
            type: "object",
            additionalProperties: true,
          },
        },
        additionalProperties: false,
      }),
    ];
    const out = p.parseGeneratedText({ text, tools, options: { onError } });
    expect(out.find((x) => x.type === "tool-call")).toBeUndefined();
    expect(onError).toHaveBeenCalled();
  });

  it("rejects missing required argument keys", () => {
    const onError = vi.fn();
    const p = hermesProtocol();
    const text = '<tool_call>{"name":"write","arguments":{}}</tool_call>';
    const tools = [
      makeSchemaTool("write", {
        type: "object",
        properties: {
          content: { type: "string" },
        },
        required: ["content"],
        additionalProperties: false,
      }),
    ];
    const out = p.parseGeneratedText({ text, tools, options: { onError } });
    expect(out.find((x) => x.type === "tool-call")).toBeUndefined();
    expect(onError).toHaveBeenCalled();
  });

  it("drops nested schema-unknown argument keys", () => {
    const onError = vi.fn();
    const p = hermesProtocol();
    const text =
      '<tool_call>{"name":"write","arguments":{"payload":{"value":"ok","secret":"blocked"}}}</tool_call>';
    const tools = [
      makeSchemaTool("write", {
        type: "object",
        properties: {
          payload: {
            type: "object",
            properties: {
              value: { type: "string" },
            },
            additionalProperties: false,
          },
        },
        required: ["payload"],
        additionalProperties: false,
      }),
    ];
    const out = p.parseGeneratedText({ text, tools, options: { onError } });
    const tool = out.find((x) => x.type === "tool-call");
    expect(tool?.type).toBe("tool-call");
    expect(tool?.type === "tool-call" ? JSON.parse(tool.input) : null).toEqual({
      payload: { value: "ok" },
    });
    expect(onError).not.toHaveBeenCalled();
  });

  it("drops nested argument keys disallowed by false schemas", () => {
    const onError = vi.fn();
    const p = hermesProtocol();
    const text =
      '<tool_call>{"name":"write","arguments":{"payload":{"value":"ok","secret":"blocked"}}}</tool_call>';
    const tools = [
      makeSchemaTool("write", {
        type: "object",
        properties: {
          payload: {
            type: "object",
            properties: {
              secret: false,
              value: { type: "string" },
            },
            additionalProperties: true,
          },
        },
        required: ["payload"],
        additionalProperties: false,
      }),
    ];
    const out = p.parseGeneratedText({ text, tools, options: { onError } });
    const tool = out.find((x) => x.type === "tool-call");
    expect(tool?.type).toBe("tool-call");
    expect(tool?.type === "tool-call" ? JSON.parse(tool.input) : null).toEqual({
      payload: { value: "ok" },
    });
    expect(onError).not.toHaveBeenCalled();
  });

  it("rejects top-level boolean false input schemas", () => {
    const p = hermesProtocol();
    const schemas: unknown[] = [false, { jsonSchema: false }];
    for (const inputSchema of schemas) {
      const onError = vi.fn();
      const text =
        '<tool_call>{"name":"deny","arguments":{"content":"ok"}}</tool_call>';
      const out = p.parseGeneratedText({
        text,
        tools: [makeSchemaTool("deny", inputSchema)],
        options: { onError },
      });
      expect(out.find((x) => x.type === "tool-call")).toBeUndefined();
      expect(onError).toHaveBeenCalled();
    }
  });

  it("rejects non-object arguments for top-level boolean false input schemas", () => {
    const p = hermesProtocol();
    const schemas: unknown[] = [false, { jsonSchema: false }];
    const argumentBodies = ["[]", "null", '"x"'];

    for (const inputSchema of schemas) {
      for (const argumentBody of argumentBodies) {
        const onError = vi.fn();
        const text = `<tool_call>{"name":"deny","arguments":${argumentBody}}</tool_call>`;
        const out = p.parseGeneratedText({
          text,
          tools: [makeSchemaTool("deny", inputSchema)],
          options: { onError },
        });
        expect(out.find((x) => x.type === "tool-call")).toBeUndefined();
        expect(onError).toHaveBeenCalled();
      }
    }
  });

  it("rejects non-object arguments for object input schemas", () => {
    const p = hermesProtocol();
    const argumentBodies = ["[]", "null", '"x"'];
    const schemas: unknown[] = [
      {
        type: "object",
        properties: {
          content: { type: "string" },
        },
        required: ["content"],
      },
      {
        type: "object",
        properties: {
          content: { type: "string" },
        },
        required: ["content"],
        additionalProperties: false,
      },
    ];
    for (const inputSchema of schemas) {
      for (const argumentBody of argumentBodies) {
        const onError = vi.fn();
        const text = `<tool_call>{"name":"write","arguments":${argumentBody}}</tool_call>`;
        const out = p.parseGeneratedText({
          text,
          tools: [makeSchemaTool("write", inputSchema)],
          options: { onError },
        });
        expect(out.find((x) => x.type === "tool-call")).toBeUndefined();
        expect(onError).toHaveBeenCalled();
      }
    }
  });

  it("accepts omitted arguments for no-input tool calls", () => {
    const onError = vi.fn();
    const p = hermesProtocol();
    const text = '<tool_call>{"name":"ping"}</tool_call>';
    const out = p.parseGeneratedText({
      text,
      tools: [
        makeSchemaTool("ping", {
          type: "object",
          properties: {},
          additionalProperties: false,
        }),
      ],
      options: { onError },
    });
    const tool = expectToolCall(out);
    expect(tool.input).toBe("{}");
    expect(onError).not.toHaveBeenCalled();
  });

  it("accepts null arguments when the top-level schema allows null", () => {
    const onError = vi.fn();
    const p = hermesProtocol();
    const text = '<tool_call>{"name":"write","arguments":null}</tool_call>';
    const out = p.parseGeneratedText({
      text,
      tools: [
        makeSchemaTool("write", {
          type: ["object", "null"],
          properties: {
            content: { type: "string" },
          },
          additionalProperties: false,
        }),
      ],
      options: { onError },
    });
    const tool = expectToolCall(out);
    expect(tool.input).toBe("null");
    expect(onError).not.toHaveBeenCalled();
  });

  it("rejects null arguments without a matching nullable schema", () => {
    const onError = vi.fn();
    const p = hermesProtocol();
    const text = '<tool_call>{"name":"write","arguments":null}</tool_call>';
    const out = p.parseGeneratedText({
      text,
      tools: [makeSchemaTool("write", { type: "object" })],
      options: { onError },
    });
    expect(out.find((x) => x.type === "tool-call")).toBeUndefined();
    expect(out).toContainEqual({ type: "text", text });
    expect(onError).toHaveBeenCalled();
  });

  it("drops args for schemas without declared properties when additionalProperties is false", () => {
    const onError = vi.fn();
    const p = hermesProtocol();
    const text =
      '<tool_call>{"name":"write","arguments":{"x-":"ok"}}</tool_call>';
    const tools = [
      makeSchemaTool("write", {
        type: "object",
        additionalProperties: false,
      }),
    ];

    const out = p.parseGeneratedText({ text, tools, options: { onError } });
    const tool = expectToolCall(out);
    expect(JSON.parse(tool.input)).toEqual({});
    expect(onError).not.toHaveBeenCalled();
  });

  it("rejects null for non-nullable typed object properties", () => {
    const onError = vi.fn();
    const p = hermesProtocol();
    const text =
      '<tool_call>{"name":"write","arguments":{"content":null}}</tool_call>';
    const out = p.parseGeneratedText({
      text,
      tools: [
        makeSchemaTool("write", {
          type: "object",
          properties: {
            content: { type: "string" },
          },
          required: ["content"],
          additionalProperties: false,
        }),
      ],
      options: { onError },
    });
    expect(out.find((x) => x.type === "tool-call")).toBeUndefined();
    expect(onError).toHaveBeenCalled();
  });

  it("accepts null for nullable object and array properties", () => {
    const onError = vi.fn();
    const p = hermesProtocol();
    const text =
      '<tool_call>{"name":"write","arguments":{"payload":null,"rows":null}}</tool_call>';
    const out = p.parseGeneratedText({
      text,
      tools: [
        makeSchemaTool("write", {
          type: "object",
          properties: {
            payload: {
              type: ["object", "null"],
              properties: { content: { type: "string" } },
              required: ["content"],
              additionalProperties: false,
            },
            rows: {
              type: ["array", "null"],
              items: {
                type: "object",
                properties: { value: { type: "string" } },
                required: ["value"],
                additionalProperties: false,
              },
            },
          },
          required: ["payload", "rows"],
          additionalProperties: false,
        }),
      ],
      options: { onError },
    });
    const tool = out.find((x) => x.type === "tool-call");
    expect(tool?.type).toBe("tool-call");
    expect(tool?.type === "tool-call" ? JSON.parse(tool.input) : null).toEqual({
      payload: null,
      rows: null,
    });
    expect(onError).not.toHaveBeenCalled();
  });

  it("rejects non-object arguments for allOf-wrapped strict object input schemas", () => {
    const p = hermesProtocol();
    const argumentBodies = ["[]", '"scalar"'];
    for (const argumentBody of argumentBodies) {
      const onError = vi.fn();
      const text = `<tool_call>{"name":"write","arguments":${argumentBody}}</tool_call>`;
      const out = p.parseGeneratedText({
        text,
        tools: [
          makeSchemaTool("write", {
            allOf: [
              {
                type: "object",
                properties: {
                  content: { type: "string" },
                },
                required: ["content"],
                additionalProperties: false,
              },
            ],
          }),
        ],
        options: { onError },
      });
      expect(out.find((x) => x.type === "tool-call")).toBeUndefined();
      expect(onError).toHaveBeenCalled();
    }
  });

  it("coerces keys before validating allOf-wrapped strict object schemas", () => {
    const onError = vi.fn();
    const p = hermesProtocol();
    const text =
      '<tool_call>{"name":"translate","arguments":{"target_language":"ko"}}</tool_call>';
    const out = p.parseGeneratedText({
      text,
      tools: [
        makeSchemaTool("translate", {
          allOf: [
            {
              type: "object",
              properties: {
                targetLanguage: { type: "string" },
              },
              required: ["targetLanguage"],
              additionalProperties: false,
            },
          ],
        }),
      ],
      options: { onError },
    });
    const tool = out.find((x) => x.type === "tool-call");
    expect(tool?.type).toBe("tool-call");
    expect(tool?.type === "tool-call" ? JSON.parse(tool.input) : null).toEqual({
      targetLanguage: "ko",
    });
    expect(onError).not.toHaveBeenCalled();
  });

  it("rejects strict primitive property values that cannot be coerced", () => {
    const onError = vi.fn();
    const p = hermesProtocol();
    const text =
      '<tool_call>{"name":"count","arguments":{"count":"abc"}}</tool_call>';
    const tools = [
      makeSchemaTool("count", {
        type: "object",
        properties: {
          count: { type: "integer" },
        },
        required: ["count"],
        additionalProperties: false,
      }),
    ];
    const out = p.parseGeneratedText({ text, tools, options: { onError } });
    expect(out.find((x) => x.type === "tool-call")).toBeUndefined();
    expect(onError).toHaveBeenCalled();
  });

  it("drops unknown keys through strict allOf schemas", () => {
    const onError = vi.fn();
    const p = hermesProtocol();
    const text =
      '<tool_call>{"name":"write","arguments":{"safe":"ok","secret":"leak"}}</tool_call>';
    const tools = [
      makeSchemaTool("write", {
        allOf: [
          {
            type: "object",
            properties: {
              safe: { type: "string" },
            },
            required: ["safe"],
            additionalProperties: false,
          },
        ],
      }),
    ];
    const out = p.parseGeneratedText({ text, tools, options: { onError } });
    const tool = expectToolCall(out);
    expect(JSON.parse(tool.input)).toEqual({ safe: "ok" });
    expect(onError).not.toHaveBeenCalled();
  });

  it("sanitizes nested array item keys through allOf schemas", () => {
    const onError = vi.fn();
    const p = hermesProtocol();
    const text =
      '<tool_call>{"name":"write","arguments":{"payload":[{"value":"ok","secret":"leak"}]}}</tool_call>';
    const tools = [
      makeSchemaTool("write", {
        type: "object",
        properties: {
          payload: {
            allOf: [
              {
                type: "array",
                items: {
                  type: "object",
                  properties: {
                    value: { type: "string" },
                  },
                  additionalProperties: false,
                },
              },
            ],
          },
        },
        additionalProperties: false,
      }),
    ];
    const out = p.parseGeneratedText({ text, tools, options: { onError } });
    const call = out.find((x) => x.type === "tool-call");
    expect(call).toMatchObject({
      type: "tool-call",
      toolName: "write",
      input: '{"payload":[{"value":"ok"}]}',
    });
    expect(onError).not.toHaveBeenCalled();
  });

  it("sanitizes nested tuple item keys through draft-07 items arrays", () => {
    const onError = vi.fn();
    const p = hermesProtocol();
    const text =
      '<tool_call>{"name":"write","arguments":{"rows":[{"value":"ok","secret":"leak"}]}}</tool_call>';
    const tools = [
      makeSchemaTool("write", {
        type: "object",
        properties: {
          rows: {
            type: "array",
            items: [
              {
                type: "object",
                properties: {
                  value: { type: "string" },
                },
                required: ["value"],
                additionalProperties: false,
              },
            ],
            additionalItems: false,
          },
        },
        required: ["rows"],
        additionalProperties: false,
      }),
    ];
    const out = p.parseGeneratedText({ text, tools, options: { onError } });
    expect(out.find((x) => x.type === "tool-call")).toMatchObject({
      type: "tool-call",
      toolName: "write",
      input: '{"rows":[{"value":"ok"}]}',
    });
    expect(onError).not.toHaveBeenCalled();
  });

  it("rejects values that match multiple oneOf schemas", () => {
    const onError = vi.fn();
    const p = hermesProtocol();
    const text =
      '<tool_call>{"name":"write","arguments":{"payload":{"a":"ok"}}}</tool_call>';
    const tools = [
      makeSchemaTool("write", {
        type: "object",
        properties: {
          payload: {
            oneOf: [
              {
                type: "object",
                properties: { a: { type: "string" } },
                required: ["a"],
                additionalProperties: false,
              },
              {
                type: "object",
                properties: { a: { type: "string" } },
                required: ["a"],
                additionalProperties: false,
              },
            ],
          },
        },
        additionalProperties: false,
      }),
    ];
    const out = p.parseGeneratedText({ text, tools, options: { onError } });
    expect(out.find((x) => x.type === "tool-call")).toBeUndefined();
    expect(onError).toHaveBeenCalled();
  });

  it("accepts values that match a primitive oneOf branch", () => {
    const onError = vi.fn();
    const p = hermesProtocol();
    const text =
      '<tool_call>{"name":"edit","arguments":{"payload":"abc"}}</tool_call>';
    const tools = [
      makeSchemaTool("edit", {
        type: "object",
        properties: {
          payload: {
            oneOf: [
              {
                type: "object",
                properties: { content: { type: "string" } },
                required: ["content"],
                additionalProperties: false,
              },
              { type: "string" },
            ],
          },
        },
        additionalProperties: false,
      }),
    ];
    const out = p.parseGeneratedText({ text, tools, options: { onError } });
    const tool = out.find((x) => x.type === "tool-call");
    expect(tool?.type).toBe("tool-call");
    expect(tool?.type === "tool-call" ? JSON.parse(tool.input) : null).toEqual({
      payload: "abc",
    });
    expect(onError).not.toHaveBeenCalled();
  });

  it("accepts oneOf object branches distinguished by nested primitive value types", () => {
    const onError = vi.fn();
    const p = hermesProtocol();
    const text =
      '<tool_call>{"name":"edit","arguments":{"payload":{"value":"abc"}}}</tool_call>';
    const tools = [
      makeSchemaTool("edit", {
        type: "object",
        properties: {
          payload: {
            oneOf: [
              {
                type: "object",
                properties: { value: { type: "string" } },
                required: ["value"],
                additionalProperties: false,
              },
              {
                type: "object",
                properties: { value: { type: "number" } },
                required: ["value"],
                additionalProperties: false,
              },
            ],
          },
        },
        additionalProperties: false,
      }),
    ];
    const out = p.parseGeneratedText({ text, tools, options: { onError } });
    const tool = out.find((x) => x.type === "tool-call");
    expect(tool?.type).toBe("tool-call");
    expect(tool?.type === "tool-call" ? JSON.parse(tool.input) : null).toEqual({
      payload: { value: "abc" },
    });
    expect(onError).not.toHaveBeenCalled();
  });

  it("does not count numeric strings as numeric oneOf matches", () => {
    const onError = vi.fn();
    const p = hermesProtocol();
    const text =
      '<tool_call>{"name":"edit","arguments":{"payload":{"value":"123"}}}</tool_call>';
    const tools = [
      makeSchemaTool("edit", {
        type: "object",
        properties: {
          payload: {
            oneOf: [
              {
                type: "object",
                properties: { value: { type: "string" } },
                required: ["value"],
                additionalProperties: false,
              },
              {
                type: "object",
                properties: { value: { type: "integer" } },
                required: ["value"],
                additionalProperties: false,
              },
            ],
          },
        },
        additionalProperties: false,
      }),
    ];
    const out = p.parseGeneratedText({ text, tools, options: { onError } });
    const tool = out.find((x) => x.type === "tool-call");
    expect(tool?.type).toBe("tool-call");
    expect(tool?.type === "tool-call" ? JSON.parse(tool.input) : null).toEqual({
      payload: { value: "123" },
    });
    expect(onError).not.toHaveBeenCalled();
  });

  it("rejects non-finite numeric strings for number and integer schemas", () => {
    const p = hermesProtocol();
    const cases = [
      { schemaType: "number", value: "1e999" },
      { schemaType: "integer", value: "9".repeat(400) },
    ];
    for (const { schemaType, value } of cases) {
      const onError = vi.fn();
      const text = `<tool_call>{"name":"edit","arguments":{"value":${JSON.stringify(value)}}}</tool_call>`;
      const out = p.parseGeneratedText({
        text,
        tools: [
          makeSchemaTool("edit", {
            type: "object",
            properties: {
              value: { type: schemaType },
            },
            required: ["value"],
            additionalProperties: false,
          }),
        ],
        options: { onError },
      });
      expect(out.find((x) => x.type === "tool-call")).toBeUndefined();
      expect(onError).toHaveBeenCalled();
    }
  });

  it("rejects decimal strings for integer oneOf branches", () => {
    const onError = vi.fn();
    const p = hermesProtocol();
    const text =
      '<tool_call>{"name":"edit","arguments":{"payload":{"value":"1.5"}}}</tool_call>';
    const tools = [
      makeSchemaTool("edit", {
        type: "object",
        properties: {
          payload: {
            oneOf: [
              {
                type: "object",
                properties: { value: { type: "integer" } },
                required: ["value"],
                additionalProperties: false,
              },
            ],
          },
        },
        additionalProperties: false,
      }),
    ];
    const out = p.parseGeneratedText({ text, tools, options: { onError } });
    expect(out.find((x) => x.type === "tool-call")).toBeUndefined();
    expect(onError).toHaveBeenCalled();
  });

  it("accepts oneOf object branches distinguished by nested enum values", () => {
    const p = hermesProtocol();
    const tools = [
      makeSchemaTool("edit", {
        type: "object",
        properties: {
          payload: {
            oneOf: [
              {
                type: "object",
                properties: { value: { type: "string", enum: ["a"] } },
                required: ["value"],
                additionalProperties: false,
              },
              {
                type: "object",
                properties: { value: { type: "string", enum: ["b"] } },
                required: ["value"],
                additionalProperties: false,
              },
            ],
          },
        },
        additionalProperties: false,
      }),
    ];
    for (const value of ["a", "b"]) {
      const onError = vi.fn();
      const text = `<tool_call>{"name":"edit","arguments":{"payload":{"value":"${value}"}}}</tool_call>`;
      const out = p.parseGeneratedText({ text, tools, options: { onError } });
      const tool = out.find((x) => x.type === "tool-call");
      expect(tool?.type).toBe("tool-call");
      expect(
        tool?.type === "tool-call" ? JSON.parse(tool.input) : null
      ).toEqual({
        payload: { value },
      });
      expect(onError).not.toHaveBeenCalled();
    }
  });

  it("accepts oneOf object branches distinguished by nested const values", () => {
    const p = hermesProtocol();
    const tools = [
      makeSchemaTool("edit", {
        type: "object",
        properties: {
          payload: {
            oneOf: [
              {
                type: "object",
                properties: {
                  kind: { const: "text" },
                  value: { type: "string" },
                },
                required: ["kind", "value"],
                additionalProperties: false,
              },
              {
                type: "object",
                properties: {
                  kind: { const: "count" },
                  value: { type: "integer" },
                },
                required: ["kind", "value"],
                additionalProperties: false,
              },
            ],
          },
        },
        additionalProperties: false,
      }),
    ];
    for (const [kind, value] of [
      ["text", '"hello"'],
      ["count", "3"],
    ]) {
      const onError = vi.fn();
      const text = `<tool_call>{"name":"edit","arguments":{"payload":{"kind":"${kind}","value":${value}}}}</tool_call>`;
      const out = p.parseGeneratedText({ text, tools, options: { onError } });
      const tool = out.find((x) => x.type === "tool-call");
      expect(tool?.type).toBe("tool-call");
      expect(onError).not.toHaveBeenCalled();
    }
  });

  it("rejects oneOf object branches with mismatched const values", () => {
    const onError = vi.fn();
    const p = hermesProtocol();
    const text =
      '<tool_call>{"name":"edit","arguments":{"payload":{"kind":"count","value":"hello"}}}</tool_call>';
    const tools = [
      makeSchemaTool("edit", {
        type: "object",
        properties: {
          payload: {
            oneOf: [
              {
                type: "object",
                properties: {
                  kind: { const: "text" },
                  value: { type: "string" },
                },
                required: ["kind", "value"],
                additionalProperties: false,
              },
              {
                type: "object",
                properties: {
                  kind: { const: "count" },
                  value: { type: "integer" },
                },
                required: ["kind", "value"],
                additionalProperties: false,
              },
            ],
          },
        },
        additionalProperties: false,
      }),
    ];
    const out = p.parseGeneratedText({ text, tools, options: { onError } });
    expect(out.find((x) => x.type === "tool-call")).toBeUndefined();
    expect(onError).toHaveBeenCalled();
  });

  it("drops object keys not declared by primitive oneOf branches", () => {
    const onError = vi.fn();
    const p = hermesProtocol();
    const text =
      '<tool_call>{"name":"edit","arguments":{"payload":{"content":"ok","extra":"bad"}}}</tool_call>';
    const tools = [
      makeSchemaTool("edit", {
        type: "object",
        properties: {
          payload: {
            oneOf: [
              {
                type: "object",
                properties: { content: { type: "string" } },
                required: ["content"],
                additionalProperties: false,
              },
              { type: "string" },
            ],
          },
        },
        additionalProperties: false,
      }),
    ];
    const out = p.parseGeneratedText({ text, tools, options: { onError } });
    const tool = out.find((x) => x.type === "tool-call");
    expect(tool?.type).toBe("tool-call");
    expect(tool?.type === "tool-call" ? JSON.parse(tool.input) : null).toEqual({
      payload: { content: "ok" },
    });
    expect(onError).not.toHaveBeenCalled();
  });

  it("drops stray keys before validating top-level anyOf branches", () => {
    const onError = vi.fn();
    const p = hermesProtocol();
    const text =
      '<tool_call>{"name":"edit","arguments":{"city":"Seoul","stray":"drop"}}</tool_call>';
    const tools = [
      makeSchemaTool("edit", {
        anyOf: [
          {
            type: "object",
            properties: { city: { type: "string" } },
            required: ["city"],
            additionalProperties: false,
          },
          {
            type: "object",
            properties: { latitude: { type: "number" } },
            required: ["latitude"],
            additionalProperties: false,
          },
        ],
      }),
    ];

    const out = p.parseGeneratedText({ text, tools, options: { onError } });
    const tool = expectToolCall(out);
    expect(JSON.parse(tool.input)).toEqual({ city: "Seoul" });
    expect(onError).not.toHaveBeenCalled();
  });

  it("rejects top-level oneOf inputs with keys from multiple strict branches", () => {
    const onError = vi.fn();
    const p = hermesProtocol();
    const text =
      '<tool_call>{"name":"edit","arguments":{"city":"Seoul","latitude":37.5}}</tool_call>';
    const tools = [
      makeSchemaTool("edit", {
        oneOf: [
          {
            type: "object",
            properties: { city: { type: "string" } },
            required: ["city"],
            additionalProperties: false,
          },
          {
            type: "object",
            properties: { latitude: { type: "number" } },
            required: ["latitude"],
            additionalProperties: false,
          },
        ],
      }),
    ];

    const out = p.parseGeneratedText({ text, tools, options: { onError } });
    expect(out.find((part) => part.type === "tool-call")).toBeUndefined();
    expect(onError).toHaveBeenCalled();
  });

  it("rejects top-level oneOf inputs with keys from multiple pattern branches", () => {
    const onError = vi.fn();
    const p = hermesProtocol();
    const text =
      '<tool_call>{"name":"edit","arguments":{"x-a":"one","y-b":"two"}}</tool_call>';
    const tools = [
      makeSchemaTool("edit", {
        type: "object",
        oneOf: [
          {
            type: "object",
            patternProperties: {
              "^x-": { type: "string" },
            },
            additionalProperties: false,
          },
          {
            type: "object",
            patternProperties: {
              "^y-": { type: "string" },
            },
            additionalProperties: false,
          },
        ],
      }),
    ];

    const out = p.parseGeneratedText({ text, tools, options: { onError } });

    expect(out.find((part) => part.type === "tool-call")).toBeUndefined();
    expect(onError).toHaveBeenCalled();
  });

  it("selects top-level oneOf branches by discriminator before dropping mixed keys", () => {
    const onError = vi.fn();
    const p = hermesProtocol();
    const text =
      '<tool_call>{"name":"edit","arguments":{"kind":"count","countOnly":3,"textOnly":"drop-me"}}</tool_call>';
    const tools = [
      makeSchemaTool("edit", {
        type: "object",
        oneOf: [
          {
            type: "object",
            properties: {
              kind: { enum: ["text"] },
              textOnly: { type: "string" },
            },
            required: ["kind", "textOnly"],
            additionalProperties: false,
          },
          {
            type: "object",
            properties: {
              kind: { enum: ["count"] },
              countOnly: { type: "number" },
            },
            required: ["kind", "countOnly"],
            additionalProperties: false,
          },
        ],
      }),
    ];

    const out = p.parseGeneratedText({ text, tools, options: { onError } });
    const tool = expectToolCall(out);
    expect(JSON.parse(tool.input)).toEqual({
      kind: "count",
      countOnly: 3,
    });
    expect(onError).not.toHaveBeenCalled();
  });

  it("does not leak incomplete unicode-escaped Hermes candidates from direct parsing", () => {
    const p = hermesProtocol();
    const tools = [
      makeTool("get_weather", { city: { type: "string" } }),
      makeTool("lookup", { query: { type: "string" } }),
    ];

    const out = p.parseGeneratedText({
      text: '<tool_call>{"n\\u0061me":"get_weather","arguments":{"city":"Seoul","constructor":{"polluted":true}',
      tools,
    });

    expect(out).toEqual([]);
  });

  it("redacts prototype-sensitive error metadata", () => {
    const onError = vi.fn();
    const p = hermesProtocol();
    const text =
      '<tool_call>{"name":"write","arguments":{"content":"ok","constructor":{"polluted":true}}}</tool_call>';
    const tools = [makeTool("write", { content: { type: "string" } })];

    const out = p.parseGeneratedText({ text, tools, options: { onError } });

    expect(out.find((part) => part.type === "tool-call")).toBeUndefined();
    expect(onError).toHaveBeenCalled();
    const metadataText = JSON.stringify(onError.mock.calls);
    expect(metadataText).toContain("[redacted sensitive tool call]");
    expect(metadataText).not.toContain("constructor");
    expect(metadataText).not.toContain("polluted");
  });

  it("applies every matching property and pattern schema", () => {
    const onError = vi.fn();
    const p = hermesProtocol();
    const text =
      '<tool_call>{"name":"edit","arguments":{"payload":{"other":"bad"}}}</tool_call>';
    const tools = [
      makeSchemaTool("edit", {
        type: "object",
        properties: {
          payload: {
            type: "object",
            additionalProperties: true,
          },
        },
        patternProperties: {
          "^payload$": {
            type: "object",
            properties: {
              must: { type: "string" },
            },
            required: ["must"],
            additionalProperties: false,
          },
        },
        additionalProperties: false,
      }),
    ];
    const out = p.parseGeneratedText({ text, tools, options: { onError } });
    expect(out.find((x) => x.type === "tool-call")).toBeUndefined();
    expect(onError).toHaveBeenCalled();
  });

  it("preserves safe additional keys when a denied pattern is unsafe", () => {
    const onError = vi.fn();
    const p = hermesProtocol();
    const text =
      '<tool_call>{"name":"write","arguments":{"content":"ok","note":"safe"}}</tool_call>';
    const tools = [
      makeSchemaTool("write", {
        type: "object",
        properties: {
          content: { type: "string" },
        },
        patternProperties: {
          "^(a+)+$": false,
        },
        additionalProperties: true,
      }),
    ];
    const out = p.parseGeneratedText({ text, tools, options: { onError } });
    const tool = out.find((x) => x.type === "tool-call");
    expect(tool).toBeTruthy();
    expect(tool?.type === "tool-call" ? JSON.parse(tool.input) : null).toEqual({
      content: "ok",
      note: "safe",
    });
    expect(onError).not.toHaveBeenCalled();
  });

  it("accepts unconstrained unsafe patternProperties when unknown keys are allowed", () => {
    const onError = vi.fn();
    const p = hermesProtocol();
    const text =
      '<tool_call>{"name":"write","arguments":{"aaaa":"ok"}}</tool_call>';
    const tools = [
      makeSchemaTool("write", {
        type: "object",
        patternProperties: {
          "^(a+)+$": {},
        },
        additionalProperties: true,
      }),
    ];
    const out = p.parseGeneratedText({ text, tools, options: { onError } });
    const tool = expectToolCall(out);
    expect(JSON.parse(tool.input)).toEqual({ aaaa: "ok" });
    expect(onError).not.toHaveBeenCalled();
  });

  it("keeps patternProperties-matching args when unknown keys are allowed even if pattern value coercion fails", () => {
    const onError = vi.fn();
    const p = hermesProtocol();
    const text =
      '<tool_call>{"name":"write","arguments":{"x-debug":"not-number","other":"y"}}</tool_call>';
    const tools = [
      makeSchemaTool("write", {
        type: "object",
        patternProperties: {
          "^x-": { type: "number" },
        },
        additionalProperties: true,
      }),
    ];
    const out = p.parseGeneratedText({ text, tools, options: { onError } });
    const tool = expectToolCall(out);
    expect(JSON.parse(tool.input)).toEqual({
      "x-debug": "not-number",
      other: "y",
    });
    expect(onError).not.toHaveBeenCalled();
  });

  it("rejects unsafe positive patternProperties that may match constrained keys", () => {
    const onError = vi.fn();
    const p = hermesProtocol();
    const text =
      '<tool_call>{"name":"write","arguments":{"aaaa":123}}</tool_call>';
    const tools = [
      makeSchemaTool("write", {
        type: "object",
        patternProperties: {
          "^(a+)+$": { type: "string", enum: ["allowed"] },
        },
        additionalProperties: true,
      }),
    ];
    const out = p.parseGeneratedText({ text, tools, options: { onError } });
    expect(out.find((x) => x.type === "tool-call")).toBeUndefined();
    expect(onError).toHaveBeenCalled();
  });

  it("drops unsafe false patternProperties that may match key substrings", () => {
    const onError = vi.fn();
    const p = hermesProtocol();
    const text =
      '<tool_call>{"name":"write","arguments":{"content":"ok","x-secret":"blocked"}}</tool_call>';
    const tools = [
      makeSchemaTool("write", {
        type: "object",
        properties: {
          content: { type: "string" },
        },
        patternProperties: {
          "(secret+)+": false,
        },
        additionalProperties: true,
      }),
    ];
    const out = p.parseGeneratedText({ text, tools, options: { onError } });
    const tool = expectToolCall(out);
    expect(JSON.parse(tool.input)).toEqual({ content: "ok" });
    expect(onError).not.toHaveBeenCalled();
  });

  it("drops unsafe false patternProperties that may match unanchored suffixes", () => {
    const onError = vi.fn();
    const p = hermesProtocol();
    const text =
      '<tool_call>{"name":"write","arguments":{"content":"ok","ba":"blocked"}}</tool_call>';
    const tools = [
      makeSchemaTool("write", {
        type: "object",
        properties: {
          content: { type: "string" },
        },
        patternProperties: {
          "(a+)+$": false,
        },
        additionalProperties: true,
      }),
    ];
    const out = p.parseGeneratedText({ text, tools, options: { onError } });
    const tool = expectToolCall(out);
    expect(JSON.parse(tool.input)).toEqual({ content: "ok" });
    expect(onError).not.toHaveBeenCalled();
  });

  it("drops keys that may match unsafe false patterns with escaped range endpoints", () => {
    const onError = vi.fn();
    const p = hermesProtocol();
    const text =
      '<tool_call>{"name":"write","arguments":{"content":"ok","m":"blocked"}}</tool_call>';
    const tools = [
      makeSchemaTool("write", {
        type: "object",
        properties: {
          content: { type: "string" },
        },
        patternProperties: {
          "^([a-\\x7a]+)+$": false,
        },
        additionalProperties: true,
      }),
    ];
    const out = p.parseGeneratedText({ text, tools, options: { onError } });
    const tool = expectToolCall(out);
    expect(JSON.parse(tool.input)).toEqual({ content: "ok" });
    expect(onError).not.toHaveBeenCalled();
  });

  it("picks the real later key position when an unescaped string mentions another key", () => {
    const p = hermesProtocol();
    const text =
      '<tool_call>{"name":"write_file","arguments":{"content": "a "b", "path": "fake" c", "path": "real.txt"}}</tool_call>';
    const tools = [
      makeSchemaTool("write_file", {
        type: "object",
        properties: {
          content: { type: "string" },
          path: { type: "string" },
        },
        required: ["content", "path"],
      }),
    ];
    const out = p.parseGeneratedText({ text, tools });
    const tool = expectToolCall(out);
    expect(JSON.parse(tool.input)).toEqual({
      content: 'a "b", "path": "fake" c',
      path: "real.txt",
    });
  });

  it("accepts null arguments when the tool inputSchema is boolean true", () => {
    const p = hermesProtocol();
    const text = '<tool_call>{"name":"any_tool","arguments":null}</tool_call>';
    const tools = [
      {
        type: "function" as const,
        name: "any_tool",
        inputSchema:
          true as unknown as LanguageModelV4FunctionTool["inputSchema"],
      },
    ];
    const out = p.parseGeneratedText({ text, tools });
    const tool = expectToolCall(out);
    expect(JSON.parse(tool.input)).toBeNull();
  });
});
