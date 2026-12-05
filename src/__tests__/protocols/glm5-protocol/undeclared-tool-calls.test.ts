import { describe, expect, it, vi } from "vitest";
import { glm5Protocol } from "../../../core/protocols/glm5/protocol";
import { runProtocolTextDeltaStream } from "../cross-protocol/tool-input/streaming-events.shared";
import {
  glm5Tools,
  normalizeContentToolCalls,
  normalizeStreamToolCalls,
} from "./shared";

const surfacing = () => glm5Protocol({ surfaceUndeclaredToolCalls: true });
const DECLARED = new Set(glm5Tools.map((t) => t.name));

async function both(text: string, protocol = surfacing()) {
  const generated = normalizeContentToolCalls(
    protocol.parseGeneratedText({ text, tools: glm5Tools })
  );
  const streamed = normalizeStreamToolCalls(
    await runProtocolTextDeltaStream({
      protocol,
      tools: glm5Tools,
      chunks: text.split(""),
    })
  );
  return { generated, streamed };
}

describe("glm5Protocol surfaceUndeclaredToolCalls", () => {
  it("fails closed by default", async () => {
    const { generated, streamed } = await both(
      "<tool_call>search_flights<arg_key>to</arg_key><arg_value>ICN</arg_value></tool_call>",
      glm5Protocol()
    );
    expect(generated).toEqual([]);
    expect(streamed).toEqual([]);
  });

  it("emits a closed undeclared call with schema-less arguments in generate and stream", async () => {
    const text =
      "<tool_call>search_flights<arg_key>to</arg_key><arg_value>ICN</arg_value></tool_call><tool_call>ping</tool_call>";
    const { generated, streamed } = await both(text);
    expect(generated).toEqual([
      { toolName: "search_flights", input: { to: "ICN" } },
      { toolName: "ping", input: {} },
    ]);
    expect(streamed).toEqual(generated);
  });

  it("reports the undeclared name as a recovery, not a drop", () => {
    const onError = vi.fn();
    surfacing().parseGeneratedText({
      text: "<tool_call>search_flights</tool_call>",
      tools: glm5Tools,
      options: { onError },
    });
    expect(onError).toHaveBeenCalledWith(
      "Recovered malformed GLM-5.2 tool call.",
      expect.objectContaining({ recoveryCodes: ["undeclared-tool-name"] })
    );
  });

  it("still prefers a declared name and its schema", async () => {
    const { generated, streamed } = await both("<tool_call>ping</tool_call>");
    expect(generated).toEqual([{ toolName: "ping", input: {} }]);
    expect(streamed).toEqual(generated);
  });

  it.each([
    [
      "a nested call",
      "<tool_call>search_flights<arg_key>q</arg_key><arg_value>a <tool_call>ping</tool_call></arg_value></tool_call>",
    ],
    [
      "a duplicate argument",
      "<tool_call>search_flights<arg_key>q</arg_key><arg_value>a</arg_value><arg_key>q</arg_key><arg_value>b</arg_value></tool_call>",
    ],
    [
      "a prototype-sensitive key",
      "<tool_call>search_flights<arg_key>__proto__</arg_key><arg_value>x</arg_value></tool_call>",
    ],
    ["a name that is not an identifier", "<tool_call>not a name</tool_call>"],
    ["the name __proto__", "<tool_call>__proto__</tool_call>"],
    [
      "the name constructor",
      "<tool_call>constructor<arg_key>a</arg_key><arg_value>1</arg_value></tool_call>",
    ],
    [
      "an undeclared call nested in an undeclared call",
      "<tool_call>search_flights<arg_key>q</arg_key><arg_value>a <tool_call>book</tool_call></arg_value></tool_call>",
    ],
    [
      "an unterminated call",
      "<tool_call>search_flights<arg_key>q</arg_key><arg_value>a</arg_value>",
    ],
    [
      "a missing </arg_key>",
      "<tool_call>search_flights<arg_key>to<arg_value>ICN</arg_value></tool_call>",
    ],
    [
      "a missing </arg_value>",
      "<tool_call>search_flights<arg_key>to</arg_key><arg_value>ICN</tool_call>",
    ],
    [
      "a JSON arguments body",
      '<tool_call>search_flights {"to":"ICN"}</tool_call>',
    ],
  ])("keeps failing closed for %s", async (_name, text) => {
    const { generated, streamed } = await both(text);
    // No undeclared call may come out, nested or outer.
    expect(generated.filter((c) => !DECLARED.has(c.toolName))).toEqual([]);
    expect(streamed.filter((c) => !DECLARED.has(c.toolName))).toEqual([]);
  });

  it("does not surface the JSON call form", async () => {
    const { generated, streamed } = await both(
      '<tool_call>{"name":"search_flights","arguments":{"to":"ICN"}}</tool_call>'
    );
    expect(generated).toEqual([]);
    expect(streamed).toEqual([]);
  });

  it("records a surfaced call's source text for the debug summary", () => {
    const text = "Searching.<tool_call>search_flights</tool_call>";
    expect(
      surfacing().extractToolCallSegments?.({ text, tools: glm5Tools })
    ).toEqual(["<tool_call>search_flights</tool_call>"]);
    expect(
      glm5Protocol().extractToolCallSegments?.({ text, tools: glm5Tools })
    ).toEqual([]);
  });

  it("keeps a call inside Markdown code non-executable", async () => {
    const { generated, streamed } = await both(
      "Example: `<tool_call>search_flights</tool_call>`."
    );
    expect(generated).toEqual([]);
    expect(streamed).toEqual([]);
  });
});
