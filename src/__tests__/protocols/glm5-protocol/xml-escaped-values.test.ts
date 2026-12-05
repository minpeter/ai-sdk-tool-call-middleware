import { describe, expect, it } from "vitest";
import { glm5Protocol } from "../../../core/protocols/glm5/protocol";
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

describe("glm5Protocol XML-escaped values, stream deltas", () => {
  it("joins the deltas of a one-chunk escaped call to the final input", async () => {
    const output = await runProtocolTextDeltaStream({
      protocol: glm5Protocol(),
      tools: glm5Tools,
      chunks: [echoCall("i &lt;= 10")],
    });
    const call = findToolCall(output);
    expect(extractToolInputDeltas(output).join("")).toBe(call.input);
    expect(JSON.parse(call.input)).toEqual({ message: "i <= 10" });
  });
});
