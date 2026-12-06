import { describe, expect, it, vi } from "vitest";

import { qwen3CoderProtocol } from "../../../../core/protocols/qwen3coder/protocol";
import { runProtocolTextDeltaStream } from "./streaming-events.shared";

describe("cross-protocol tool-input streaming events: qwen3coder", () => {
  const protocol = qwen3CoderProtocol();

  function runQwenRawFallbackStream(
    chunks: string[],
    emitRawToolCallTextOnError = false
  ) {
    return runProtocolTextDeltaStream({
      protocol,
      tools: [],
      chunks,
      options: { emitRawToolCallTextOnError },
    });
  }

  it("qwen3CoderProtocol preserves trailing plain text when finish-time malformed tool_call parse fails", async () => {
    const out = await runQwenRawFallbackStream([
      "<tool_call><function><parameter=x>1</parameter></tool_call>AFTER",
    ]);

    const textOut = out
      .filter((part) => part.type === "text-delta")
      .map((part) => (part as { delta: string }).delta)
      .join("");

    expect(out.some((part) => part.type === "tool-call")).toBe(false);
    expect(out.some((part) => part.type === "tool-input-start")).toBe(false);
    expect(out.some((part) => part.type === "tool-input-delta")).toBe(false);
    expect(out.some((part) => part.type === "tool-input-end")).toBe(false);
    expect(textOut).toContain("AFTER");
    expect(textOut).not.toContain("<tool_call>");
  });

  it("qwen3CoderProtocol emits a malformed call's raw fallback once without duplicating trailing text", async () => {
    const input =
      "<tool_call><function><parameter=x>1</parameter></tool_call>AFTER";
    const out = await runQwenRawFallbackStream([input], true);

    const textOut = out
      .filter((part) => part.type === "text-delta")
      .map((part) => (part as { delta: string }).delta)
      .join("");

    expect(out.some((part) => part.type === "tool-call")).toBe(false);
    expect(out.some((part) => part.type === "tool-input-start")).toBe(false);
    expect(out.some((part) => part.type === "tool-input-delta")).toBe(false);
    expect(out.some((part) => part.type === "tool-input-end")).toBe(false);
    // The nameless call ends at its container's </tool_call>, as generate
    // splits it, so its raw text is the call block (like any closed block
    // that fails), followed once by the prose after the container.
    expect(textOut).toBe("<function><parameter=x>1</parameter>AFTER");
  });

  it("qwen3CoderProtocol flushes buffered partial tool_call at finish as text when enabled", async () => {
    const out = await runQwenRawFallbackStream(
      ["<tool_call><function=get_weather"],
      true
    );

    const leakedText = out
      .filter((part) => part.type === "text-delta")
      .map((part) => (part as { delta: string }).delta)
      .join("");

    expect(out.some((part) => part.type === "tool-call")).toBe(false);
    expect(out.some((part) => part.type === "tool-input-start")).toBe(false);
    expect(out.some((part) => part.type === "tool-input-delta")).toBe(false);
    expect(out.some((part) => part.type === "tool-input-end")).toBe(false);
    expect(leakedText).toContain("<tool_call");
    expect(leakedText).toContain("<function=get_weather");
  });

  it("qwen3CoderProtocol emits raw malformed tool_call text when tool name is missing and raw fallback is enabled", async () => {
    const out = await runQwenRawFallbackStream(
      [
        "before ",
        "<tool_call><parameter=x>1</parameter></tool_call>",
        " after",
      ],
      true
    );

    const leakedText = out
      .filter((part) => part.type === "text-delta")
      .map((part) => (part as { delta: string }).delta)
      .join("");

    expect(out.some((part) => part.type === "tool-call")).toBe(false);
    expect(out.some((part) => part.type === "tool-input-start")).toBe(false);
    expect(out.some((part) => part.type === "tool-input-delta")).toBe(false);
    expect(out.some((part) => part.type === "tool-input-end")).toBe(false);
    expect(leakedText).toContain("before ");
    expect(leakedText).toContain(
      "<tool_call><parameter=x>1</parameter></tool_call>"
    );
    expect(leakedText).toContain(" after");
  });

  it("qwen3CoderProtocol emits full raw malformed implicit-call text at finish when raw fallback is enabled", async () => {
    const out = await runQwenRawFallbackStream(
      ["<function><parameter=x>1</parameter>"],
      true
    );

    const leakedText = out
      .filter((part) => part.type === "text-delta")
      .map((part) => (part as { delta: string }).delta)
      .join("");

    expect(out.some((part) => part.type === "tool-call")).toBe(false);
    expect(out.some((part) => part.type === "tool-input-start")).toBe(false);
    expect(out.some((part) => part.type === "tool-input-delta")).toBe(false);
    expect(out.some((part) => part.type === "tool-input-end")).toBe(false);
    expect(leakedText).toContain("<function><parameter=x>1</parameter>");
  });

  it("qwen3CoderProtocol reports structured drop metadata for unfinished named tool_call at finish", async () => {
    const onError = vi.fn();
    await runProtocolTextDeltaStream({
      protocol,
      tools: [],
      chunks: ["<tool_call><function=get_weather"],
      options: { onError },
    });

    expect(onError).toHaveBeenCalledTimes(1);
    const [, metadata] = onError.mock.calls[0];
    expect(metadata).toMatchObject({
      toolName: "get_weather",
      dropReason: "unfinished-tool-call",
    });
    expect(metadata.toolCallId).toBeUndefined();
    expect(metadata.toolCall).toContain("<tool_call");
    expect(metadata.toolCall).toContain("<function=get_weather");
  });

  it("qwen3CoderProtocol suppresses buffered partial tool_call at finish by default", async () => {
    const out = await runQwenRawFallbackStream([
      "<tool_call><function=get_weather",
    ]);

    const leakedText = out
      .filter((part) => part.type === "text-delta")
      .map((part) => (part as { delta: string }).delta)
      .join("");

    expect(out.some((part) => part.type === "tool-call")).toBe(false);
    expect(leakedText).not.toContain("<tool_call");
  });
});
