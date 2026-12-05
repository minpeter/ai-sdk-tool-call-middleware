import type { LanguageModelV4StreamPart } from "@ai-sdk/provider";
import { describe, expect, it, vi } from "vitest";
import { glm5Protocol } from "../../../core/protocols/glm5/protocol";
import { stopFinishReason, zeroUsage } from "../../test-helpers";
import {
  extractToolInputDeltas,
  findToolCall,
  runProtocolTextDeltaStream,
} from "../cross-protocol/tool-input/streaming-events.shared";
import {
  glm5Tools,
  normalizeContentToolCalls,
  normalizeStreamToolCalls,
} from "./shared";

/**
 * `<arg_value>` text is the model's text as written, except that a string
 * value the model XML-escaped as a whole (an entity and no bare `<` or `&`)
 * is decoded.
 */

const ESCAPED_VALUES: [written: string, decoded: string][] = [
  ["for (let i = 1; i &lt;= 10; i++) {}", "for (let i = 1; i <= 10; i++) {}"],
  ["function id&lt;T&gt;(x: T): T", "function id<T>(x: T): T"],
  ["a &lt; b &amp;&amp; c > d", "a < b && c > d"],
  ["Tom &amp; Jerry", "Tom & Jerry"],
  ["&#60;tag&#x3E; &quot;q&quot; &apos;s&apos;", "<tag> \"q\" 's'"],
];

const RAW_VALUES = [
  'text.replace(/&/g, "&amp;")',
  'text.replace(/</g, "&lt;")',
  "<li>One &amp; two</li>",
  "a &lt; b && c",
  "AT&T &amp; co",
  "if (a < b) { x = '&lt;'; }",
];

function echoCall(value: string): string {
  return `<tool_call>echo<arg_key>message</arg_key><arg_value>${value}</arg_value></tool_call>`;
}

function generate(text: string, protocol = glm5Protocol()) {
  return normalizeContentToolCalls(
    protocol.parseGeneratedText({ text, tools: glm5Tools })
  );
}

async function streamWhole(text: string, protocol = glm5Protocol()) {
  return normalizeStreamToolCalls(
    await runProtocolTextDeltaStream({
      protocol,
      tools: glm5Tools,
      chunks: [text],
    })
  );
}

describe("glm5Protocol XML-escaped string values", () => {
  it.each(ESCAPED_VALUES)(
    "decodes a fully escaped value %j in generate and stream",
    async (written, decoded) => {
      const text = echoCall(written);
      const expected = [{ toolName: "echo", input: { message: decoded } }];
      expect(generate(text)).toEqual(expected);
      expect(await streamWhole(text)).toEqual(expected);
    }
  );

  it.each(RAW_VALUES)(
    "keeps a value with a bare `<` or `&` raw: %j",
    async (written) => {
      const text = echoCall(written);
      const expected = [{ toolName: "echo", input: { message: written } }];
      expect(generate(text)).toEqual(expected);
      expect(await streamWhole(text)).toEqual(expected);
    }
  );

  it("decides per value, after the layout boundary normalization", async () => {
    const protocol = glm5Protocol({ stringBoundaryNormalization: "layout" });
    const text = [
      "<tool_call>get-weather",
      "<arg_key>city</arg_key><arg_value>\n  Seoul &amp; Busan\n</arg_value>",
      "<arg_key>user-id</arg_key><arg_value>\n  a&b &amp;\n</arg_value>",
      "</tool_call>",
    ].join("");
    const expected = [
      {
        toolName: "get-weather",
        input: { city: "Seoul & Busan", "user-id": "a&b &amp;" },
      },
    ];
    expect(generate(text, protocol)).toEqual(expected);
    expect(await streamWhole(text, protocol)).toEqual(expected);
  });

  it("decodes a string value of an argument with no declared type", async () => {
    const text = [
      "<tool_call>open_action",
      "<arg_key>code</arg_key><arg_value>i &lt;= 10</arg_value>",
      "<arg_key>raw</arg_key><arg_value>i &lt;= 10 && ok</arg_value>",
      "<arg_key>count</arg_key><arg_value>3</arg_value>",
      "</tool_call>",
    ].join("");
    const expected = [
      {
        toolName: "open_action",
        input: { code: "i <= 10", raw: "i &lt;= 10 && ok", count: 3 },
      },
    ];
    expect(generate(text)).toEqual(expected);
    expect(await streamWhole(text)).toEqual(expected);
  });

  it("never decodes a value parsed as JSON", async () => {
    const text = [
      "<tool_call>typed_action",
      '<arg_key>tags</arg_key><arg_value>["a &amp; b", "&lt;c&gt;"]</arg_value>',
      '<arg_key>config</arg_key><arg_value>{"mode":"x &amp; y"}</arg_value>',
      "<arg_key>text</arg_key><arg_value>x &amp; y</arg_value>",
      "</tool_call>",
    ].join("");
    const expected = [
      {
        toolName: "typed_action",
        input: {
          tags: ["a &amp; b", "&lt;c&gt;"],
          config: { mode: "x &amp; y" },
          text: "x & y",
        },
      },
    ];
    expect(generate(text)).toEqual(expected);
    expect(await streamWhole(text)).toEqual(expected);
  });

  it.each([
    '<tool_call>{"name":"echo","arguments":{"message":"Tom &amp; Jerry"}}</tool_call>',
    '<tool_call>echo\n{"message":"Tom &amp; Jerry"}</tool_call>',
  ])("never decodes the JSON call forms: %j", async (text) => {
    const expected = [
      { toolName: "echo", input: { message: "Tom &amp; Jerry" } },
    ];
    expect(generate(text)).toEqual(expected);
    expect(await streamWhole(text)).toEqual(expected);
  });

  it("does not decode argument keys", async () => {
    const protocol = glm5Protocol({ recoverNames: false });
    const text =
      "<tool_call>get-weather<arg_key>city</arg_key><arg_value>Seoul</arg_value><arg_key>user&#45;id</arg_key><arg_value>7</arg_value></tool_call>";
    const expected = [{ toolName: "get-weather", input: { city: "Seoul" } }];
    expect(generate(text, protocol)).toEqual(expected);
    expect(await streamWhole(text, protocol)).toEqual(expected);
  });
});

describe("glm5Protocol XML-escaped values with surfaceUndeclaredToolCalls", () => {
  const surfacing = () => glm5Protocol({ surfaceUndeclaredToolCalls: true });

  it("surfaces a closed undeclared call and decodes its escaped string value", async () => {
    const text =
      "<tool_call>run_code<arg_key>code</arg_key><arg_value>i &lt;= 10</arg_value><arg_key>raw</arg_key><arg_value>a && b</arg_value></tool_call>";
    const expected = [
      { toolName: "run_code", input: { code: "i <= 10", raw: "a && b" } },
    ];
    expect(generate(text, surfacing())).toEqual(expected);
    expect(await streamWhole(text, surfacing())).toEqual(expected);
  });

  it("still fails closed for an undeclared call by default", async () => {
    const text =
      "<tool_call>run_code<arg_key>code</arg_key><arg_value>i &lt;= 10</arg_value></tool_call>";
    expect(generate(text)).toEqual([]);
    expect(await streamWhole(text)).toEqual([]);
  });

  it("still fails closed for a repaired undeclared call", async () => {
    const text =
      "<tool_call>run_code<arg_key>code</arg_key><arg_value>i &lt;= 10</tool_call>";
    expect(generate(text, surfacing())).toEqual([]);
    expect(await streamWhole(text, surfacing())).toEqual([]);
  });
});

describe("glm5Protocol XML-escaped values and the fail-closed rules", () => {
  it("still rejects a call whose decoded key would be prototype-sensitive", async () => {
    const text =
      "<tool_call>echo<arg_key>&#95;&#95;proto&#95;&#95;</arg_key><arg_value>a &amp; b</arg_value></tool_call>";
    expect(generate(text)).toEqual([]);
    expect(await streamWhole(text)).toEqual([]);
  });

  it("does not let an escaped `</tool_call>` inside a value close the call", async () => {
    const text = echoCall("a &lt;/tool_call&gt; b");
    const expected = [
      { toolName: "echo", input: { message: "a </tool_call> b" } },
    ];
    expect(generate(text)).toEqual(expected);
    expect(await streamWhole(text)).toEqual(expected);
  });

  it("keeps an escaped call inside a value as text, but still rejects a literal nested call", () => {
    const nested =
      "<tool_call>echo<arg_key>message</arg_key><arg_value>&lt;tool_call&gt;ping&lt;/tool_call&gt;</arg_value></tool_call>";
    expect(generate(nested)).toEqual([
      { toolName: "echo", input: { message: "<tool_call>ping</tool_call>" } },
    ]);

    const literal =
      "<tool_call>echo<arg_key>message</arg_key><arg_value><tool_call>ping</tool_call></arg_value></tool_call>";
    expect(generate(literal)).toEqual([]);
  });
});

function chunkText(text: string, size: number): string[] {
  const chunks: string[] = [];
  for (let start = 0; start < text.length; start += size) {
    chunks.push(text.slice(start, start + size));
  }
  return chunks;
}

interface StreamHarness {
  deltas: () => string;
  finish: () => Promise<LanguageModelV4StreamPart[]>;
  writeText: (delta: string) => Promise<void>;
}

function createStreamHarness(protocol = glm5Protocol()): StreamHarness {
  const transformer = protocol.createStreamParser({ tools: glm5Tools });
  const writer = transformer.writable.getWriter();
  const reader = transformer.readable.getReader();
  const parts: LanguageModelV4StreamPart[] = [];
  const collect = (async () => {
    while (true) {
      const result = await reader.read();
      if (result.done) {
        return;
      }
      parts.push(result.value);
    }
  })();
  return {
    deltas: () => extractToolInputDeltas(parts).join(""),
    async writeText(delta) {
      await writer.write({ type: "text-delta", id: "fixture", delta });
    },
    async finish() {
      await writer.write({
        type: "finish",
        finishReason: stopFinishReason,
        usage: zeroUsage,
      });
      await writer.close();
      await collect;
      return parts;
    },
  };
}

const CHUNKED_CASES: { name: string; expected: unknown; text: string }[] = [
  {
    name: "an escaped value",
    text: echoCall("for (let i = 1; i &lt;= 10; i++) { a &amp;&amp; b; }"),
    expected: { message: "for (let i = 1; i <= 10; i++) { a && b; }" },
  },
  {
    name: "a raw value with literal entities",
    text: echoCall('text.replace(/&/g, "&amp;").replace(/</g, "&lt;")'),
    expected: { message: 'text.replace(/&/g, "&amp;").replace(/</g, "&lt;")' },
  },
  {
    name: "a raw value whose bare `&` comes last",
    text: echoCall("x &lt; y &amp; z && w"),
    expected: { message: "x &lt; y &amp; z && w" },
  },
  {
    name: "escaped and raw values in one call",
    text: [
      "<tool_call>typed_action",
      "<arg_key>text</arg_key><arg_value>a &lt;b&gt; &#x1F680; c</arg_value>",
      "<arg_key>truthy_text</arg_key><arg_value>AT&T &amp; co</arg_value>",
      "<arg_key>count</arg_key><arg_value>7</arg_value>",
      "<arg_key>nullable_text</arg_key><arg_value>Tom &amp; Jerry</arg_value>",
      "</tool_call>",
    ].join(""),
    expected: {
      text: "a <b> 🚀 c",
      truthy_text: "AT&T &amp; co",
      count: 7,
      nullable_text: "Tom & Jerry",
    },
  },
  {
    name: "an escaped value that ends in an entity",
    text: echoCall("i &lt;"),
    expected: { message: "i <" },
  },
];

describe("glm5Protocol XML-escaped values, stream deltas", () => {
  it.each(CHUNKED_CASES)(
    "joins the deltas to the final input at every chunk size: $name",
    async ({ expected, text }) => {
      for (let size = 1; size <= text.length; size += 1) {
        const output = await runProtocolTextDeltaStream({
          protocol: glm5Protocol(),
          tools: glm5Tools,
          chunks: chunkText(text, size),
        });
        const call = findToolCall(output);
        expect(JSON.parse(call.input), `size=${size}`).toEqual(expected);
        expect(extractToolInputDeltas(output).join(""), `size=${size}`).toBe(
          call.input
        );
      }
    },
    20_000
  );

  it("streams the text before the first `&` and holds the rest until the value is known to be raw", async () => {
    const harness = createStreamHarness();
    const head = `begin-${"x".repeat(64)} `;
    await harness.writeText(
      `<tool_call>echo<arg_key>message</arg_key><arg_value>${head}i &lt;= 10`
    );
    await vi.waitFor(() => {
      expect(harness.deltas()).toContain(head);
    });
    expect(harness.deltas()).not.toContain("&lt;");
    expect(harness.deltas()).not.toContain("i <");

    await harness.writeText(` && ${"y".repeat(256)}`);
    await vi.waitFor(() => {
      expect(harness.deltas()).toContain("i &lt;= 10 && y");
    });

    await harness.writeText("</arg_value></tool_call>");
    const output = await harness.finish();
    const call = findToolCall(output);
    expect(extractToolInputDeltas(output).join("")).toBe(call.input);
    expect(JSON.parse(call.input)).toEqual({
      message: `${head}i &lt;= 10 && ${"y".repeat(256)}`,
    });
  });

  it.each([
    ["</tool_call>", { message: "x & y" }],
    [
      " more</arg_value></tool_call>",
      { message: "x &amp; y</arg_value> more" },
    ],
  ])(
    "does not stream a decoded value before its `</arg_value>` is known to close it, then %j",
    async (rest, expected) => {
      const harness = createStreamHarness();
      await harness.writeText(
        "<tool_call>echo<arg_key>message</arg_key><arg_value>x &amp; y</arg_value>"
      );
      await vi.waitFor(() => {
        expect(harness.deltas()).toContain('"message"');
      });
      expect(harness.deltas()).not.toContain("x & y");

      await harness.writeText(rest);
      const output = await harness.finish();
      const call = findToolCall(output);
      expect(extractToolInputDeltas(output).join("")).toBe(call.input);
      expect(JSON.parse(call.input)).toEqual(expected);
    }
  );
});

describe("glm5Protocol XML-escaped values in non-streamable string schemas", () => {
  // `enum`/`const` strings are not streamed piece by piece; holding back a
  // tentatively closed value must not drop it from the progress input, or
  // the final input no longer extends the emitted deltas.
  const enumTools = [
    {
      type: "function" as const,
      name: "pick",
      inputSchema: {
        type: "object",
        properties: {
          mode: { type: "string", enum: ["a & b", "c"] },
          tag: { type: "string", const: "x < y" },
          note: { type: "string" },
        },
      },
    },
  ];

  it("keeps the decoded value and consistent deltas at every chunk size", async () => {
    const text =
      "<tool_call>pick<arg_key>mode</arg_key><arg_value>a &amp; b</arg_value><arg_key>tag</arg_key><arg_value>x &lt; y</arg_value><arg_key>note</arg_key><arg_value>ok</arg_value></tool_call>";
    for (let size = 1; size <= text.length; size += 1) {
      const output = await runProtocolTextDeltaStream({
        protocol: glm5Protocol(),
        tools: enumTools,
        chunks: chunkText(text, size),
      });
      const call = findToolCall(output);
      expect(JSON.parse(call.input), `size=${size}`).toEqual({
        mode: "a & b",
        tag: "x < y",
        note: "ok",
      });
      expect(extractToolInputDeltas(output).join(""), `size=${size}`).toBe(
        call.input
      );
    }
  }, 20_000);

  it("defers tentatively closed non-string and nullable values until confirmed", async () => {
    const tools = [
      {
        type: "function" as const,
        name: "write_note",
        inputSchema: {
          type: "object",
          properties: {
            title: { type: "string" },
            body: { type: ["string", "null"] },
          },
          required: ["title", "body"],
        },
      },
      {
        type: "function" as const,
        name: "open_action",
        inputSchema: { type: "object" },
      },
    ];
    const pad = " ".repeat(40);
    const cases = [
      {
        name: "nullable string continuing past literal </arg_value>",
        text: "<tool_call>write_note<arg_key>title</arg_key><arg_value>debugging notes for parser</arg_value><arg_key>body</arg_key><arg_value>null</arg_value> is valid here</arg_value></tool_call>",
        expected: {
          title: "debugging notes for parser",
          body: "null</arg_value> is valid here",
        },
      },
      {
        name: "nullable string resolving to null",
        text: "<tool_call>write_note<arg_key>title</arg_key><arg_value>debugging notes for parser</arg_value><arg_key>body</arg_key><arg_value>null</arg_value></tool_call>",
        expected: {
          title: "debugging notes for parser",
          body: null,
        },
      },
      {
        name: "untyped numeric prefix continuing past literal </arg_value>",
        text: `<tool_call>open_action<arg_key>val</arg_key><arg_value>${pad}123</arg_value> units</arg_value></tool_call>`,
        expected: {
          val: `${pad}123</arg_value> units`,
        },
      },
    ];

    for (const testCase of cases) {
      for (const size of [1, 7, 18, 55, testCase.text.length]) {
        const errors: string[] = [];
        const output = await runProtocolTextDeltaStream({
          protocol: glm5Protocol(),
          tools,
          chunks: chunkText(testCase.text, size),
          options: { onError: (message) => errors.push(message) },
        });
        expect(errors, `${testCase.name} size=${size}`).toEqual([]);
        const call = findToolCall(output);
        expect(JSON.parse(call.input), `${testCase.name} size=${size}`).toEqual(
          testCase.expected
        );
        expect(
          extractToolInputDeltas(output).join(""),
          `${testCase.name} size=${size}`
        ).toBe(call.input);
      }
    }
  }, 20_000);
});
