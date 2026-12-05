import type { LanguageModelV4FunctionTool } from "@ai-sdk/provider";
import { describe, expect, it } from "vitest";
import { morphXmlProtocol } from "../../../../core/protocols/morph-xml/protocol";
import { runProtocolTextDeltaStream } from "../../cross-protocol/tool-input/streaming-events.shared";

/**
 * Progress candidates whose object items are not objects are held back
 * (a misread `<item>` wrapper). A null item is still a valid item when the
 * item schema admits null, so it must not stall progress for the array.
 */
const tool: LanguageModelV4FunctionTool = {
  type: "function",
  name: "t",
  inputSchema: {
    type: "object",
    properties: {
      items: {
        type: "array",
        items: {
          type: ["object", "null"],
          properties: { a: { type: "string" } },
        },
      },
    },
  },
};

describe("morph-xml stream: progress for arrays of nullable objects", () => {
  it("streams progress before the final input when an item is null", async () => {
    const text = `<t><items><item>null</item><item><a>${"x".repeat(200)}</a></item></items></t>`;
    const parts = await runProtocolTextDeltaStream({
      protocol: morphXmlProtocol(),
      tools: [tool],
      chunks: text.match(/[\s\S]{1,7}/g) ?? [],
    });
    const deltas = parts.flatMap((p) =>
      p.type === "tool-input-delta" ? [p.delta] : []
    );
    const call = parts.find((p) => p.type === "tool-call") as
      | { input: string }
      | undefined;
    expect(JSON.parse(call?.input ?? "null")).toEqual({
      items: [null, { a: "x".repeat(200) }],
    });
    // More than the single final flush: progress ran while the value streamed.
    expect(deltas.length).toBeGreaterThan(1);
    expect(deltas.join("")).toBe(call?.input);
  });
});
