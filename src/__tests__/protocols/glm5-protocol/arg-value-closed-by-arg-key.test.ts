import type { LanguageModelV4FunctionTool } from "@ai-sdk/provider";
import { describe, expect, it, vi } from "vitest";
import { glm5Protocol } from "../../../core/protocols/glm5/protocol";
import type { ParserOptions } from "../../../core/protocols/protocol-interface";
import { runProtocolTextDeltaStream } from "../cross-protocol/tool-input/streaming-events.shared";
import { normalizeContentToolCalls, normalizeStreamToolCalls } from "./shared";

const tools: LanguageModelV4FunctionTool[] = [
  {
    type: "function",
    name: "get_weather",
    inputSchema: {
      type: "object",
      properties: {
        city: { type: "string" },
        unit: { type: "string", enum: ["celsius", "fahrenheit"] },
      },
      required: ["city"],
    },
  },
  {
    type: "function",
    name: "getUserProfile",
    inputSchema: {
      type: "object",
      properties: {
        userId: { type: "string" },
        includeHistory: { type: "boolean" },
      },
      required: ["userId", "includeHistory"],
    },
  },
  {
    type: "function",
    name: "echo",
    inputSchema: {
      type: "object",
      properties: {
        message: { type: "string" },
        note: { type: "string" },
      },
      required: ["message"],
    },
  },
];

const RECOVERY = "recovered-arg-value-closed-by-arg-key-close";

async function both(
  text: string,
  protocol = glm5Protocol(),
  options: ParserOptions = {}
) {
  const generated = normalizeContentToolCalls(
    protocol.parseGeneratedText({ text, tools, options })
  );
  const streamed: ReturnType<typeof normalizeStreamToolCalls>[] = [];
  for (const chunks of [text.split(""), [text]]) {
    streamed.push(
      normalizeStreamToolCalls(
        await runProtocolTextDeltaStream({ protocol, tools, chunks, options })
      )
    );
  }
  return { generated, streamed };
}

describe("glm5: a value closed by `</arg_key>` instead of `</arg_value>`", () => {
  it("ends the value at `</arg_key>` followed by the next `<arg_key>` (live outputs)", async () => {
    const parallel =
      "<tool_call>get_weather<arg_key>city</arg_key><arg_value>Tokyo</arg_value><arg_key>unit</arg_key><arg_value>celsius</arg_value></tool_call>\n<tool_call>get_weather<arg_key>city</arg_key><arg_value>Paris</arg_key><arg_key>unit</arg_key><arg_value>celsius</arg_value></tool_call>";
    const expected = [
      { toolName: "get_weather", input: { city: "Tokyo", unit: "celsius" } },
      { toolName: "get_weather", input: { city: "Paris", unit: "celsius" } },
    ];
    const onError = vi.fn();
    const { generated, streamed } = await both(parallel, glm5Protocol(), {
      onError,
    });
    expect(generated).toEqual(expected);
    expect(streamed).toEqual([expected, expected]);
    expect(onError).toHaveBeenCalledWith(
      expect.stringContaining("Recovered malformed"),
      expect.objectContaining({ recoveryCodes: [RECOVERY] })
    );
    // Streamed deltas never showed the markup, so the final input extends
    // them and nothing is dropped as non-monotonic.
    expect(onError.mock.calls.map(([, meta]) => meta?.dropReason)).toEqual(
      expect.not.arrayContaining(["non-monotonic-glm5-stream-input"])
    );

    const profile =
      "<tool_call>getUserProfile<arg_key>userId</arg_key><arg_value>u-42</arg_key><arg_key>includeHistory</arg_key><arg_value>true</arg_value></tool_call>";
    const profileCall = [
      {
        toolName: "getUserProfile",
        input: { userId: "u-42", includeHistory: true },
      },
    ];
    const result = await both(profile);
    expect(result.generated).toEqual(profileCall);
    expect(result.streamed).toEqual([profileCall, profileCall]);
  });

  it("ends the last value at `</arg_key>` followed by `</tool_call>`", async () => {
    const text =
      "<tool_call>echo<arg_key>message</arg_key><arg_value>hello</arg_key>\n</tool_call>";
    const expected = [{ toolName: "echo", input: { message: "hello" } }];
    const { generated, streamed } = await both(text);
    expect(generated).toEqual(expected);
    expect(streamed).toEqual([expected, expected]);
  });

  it("tries a later `</tool_call>` when the value goes on past `</arg_key></tool_call>`", async () => {
    // Two close candidates. The first one parses only by ending the value at
    // `</arg_key>`; the second closes it with `</arg_value>`, so it wins.
    const text =
      "<tool_call>echo<arg_key>message</arg_key><arg_value>see </arg_key></tool_call> here</arg_value></tool_call> after";
    const expected = [
      {
        toolName: "echo",
        input: { message: "see </arg_key></tool_call> here" },
      },
    ];
    const { generated, streamed } = await both(text);
    expect(generated).toEqual(expected);
    expect(streamed).toEqual([expected, expected]);
  });

  it("picks the same later deferred `</tool_call>` in generate and stream after a closed value containing `</arg_key></tool_call>`", async () => {
    const text =
      "<tool_call>echo<arg_key>message</arg_key><arg_value>see </arg_key></tool_call> here</arg_value><arg_key>note</arg_key><arg_value>x</tool_call> after";
    const expected = [
      {
        toolName: "echo",
        input: { message: "see </arg_key></tool_call> here", note: "x" },
      },
    ];
    const { generated, streamed } = await both(text);
    expect(generated).toEqual(expected);
    expect(streamed).toEqual([expected, expected]);
  });

  it("ends the value at `</arg_key></tool_call>` when the next call starts", async () => {
    const text =
      "<tool_call>echo<arg_key>message</arg_key><arg_value>one</arg_key></tool_call>\n<tool_call>echo<arg_key>message</arg_key><arg_value>two</arg_value></tool_call>";
    const expected = [
      { toolName: "echo", input: { message: "one" } },
      { toolName: "echo", input: { message: "two" } },
    ];
    const { generated, streamed } = await both(text);
    expect(generated).toEqual(expected);
    expect(streamed).toEqual([expected, expected]);
  });

  it("keeps `</arg_key>` as value text anywhere else", async () => {
    const text =
      "<tool_call>echo<arg_key>message</arg_key><arg_value>a </arg_key> b</arg_value></tool_call>";
    const expected = [
      { toolName: "echo", input: { message: "a </arg_key> b" } },
    ];
    const { generated, streamed } = await both(text);
    expect(generated).toEqual(expected);
    expect(streamed).toEqual([expected, expected]);
  });

  it("still rejects a repaired undeclared call", async () => {
    const text =
      "<tool_call>search_flights<arg_key>to</arg_key><arg_value>ICN</arg_key><arg_key>from</arg_key><arg_value>NRT</arg_value></tool_call>";
    const { generated, streamed } = await both(
      text,
      glm5Protocol({ surfaceUndeclaredToolCalls: true })
    );
    expect(generated).toEqual([]);
    expect(streamed).toEqual([[], []]);
  });

  it("does not forget a nested <tool_call> opened outside <arg_value> when an inner </arg_value> closes", async () => {
    for (const text of [
      // Unclosed outer + nested call whose inner </arg_value> closes back to depth 0.
      "<tool_call>echo<arg_key>message</arg_key><arg_value>one</arg_value><tool_call>echo<arg_key>message</arg_key><arg_value>two</arg_value>",
      // Same with a trailing </tool_call> that only closes after an unclosed arg_value.
      "<tool_call>echo<arg_key>message</arg_key><arg_value>one</arg_value><tool_call>echo<arg_key>message</arg_key><arg_value>two</arg_value><arg_key>note</arg_key><arg_value>three</tool_call>",
    ]) {
      const { generated, streamed } = await both(text);
      expect(generated, text).toEqual([]);
      expect(streamed, text).toEqual([[], []]);
    }
  });
});
