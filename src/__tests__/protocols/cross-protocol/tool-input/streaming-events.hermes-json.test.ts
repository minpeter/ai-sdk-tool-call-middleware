import type { LanguageModelV4StreamPart } from "@ai-sdk/provider";
import { describe, expect, it, vi } from "vitest";
import { hermesProtocol } from "../../../../core/protocols/hermes/protocol";
import { createHermesStreamParser } from "../../../../core/protocols/hermes/stream-parser";
import { toolInputStreamFixtures } from "../../../fixtures/tool-input-stream-fixtures";
import { stopFinishReason, zeroUsage } from "../../../test-helpers";
import {
  assertCanonicalAiSdkEventOrder,
  assertCoreAiSdkEventCoverage,
  extractToolInputTimeline,
  runProtocolTextDeltaStream,
} from "./streaming-events.shared";

describe("cross-protocol tool-input streaming events: hermes json", () => {
  const fixture = toolInputStreamFixtures.json;
  const protocol = hermesProtocol();

  function runHermesJsonStream(chunks: string[]) {
    return runProtocolTextDeltaStream({
      protocol,
      tools: fixture.tools,
      chunks,
    });
  }

  it("json protocol emits tool-input-start/delta/end and reconciles id with tool-call", async () => {
    const out = await runHermesJsonStream(fixture.progressiveChunks);

    const { starts, deltas, ends } = extractToolInputTimeline(out);
    const toolCall = out.find((part) => part.type === "tool-call") as {
      type: "tool-call";
      toolCallId: string;
      toolName: string;
      input: string;
    };

    expect(starts).toHaveLength(1);
    expect(deltas.length).toBeGreaterThan(0);
    expect(ends).toHaveLength(1);
    expect(starts[0].toolName).toBe("get_weather");
    expect(starts[0].id).toBe(ends[0].id);
    expect(toolCall.toolCallId).toBe(starts[0].id);
    expect(toolCall.toolName).toBe("get_weather");
    expect(toolCall.input).toBe('{"location":"Seoul","unit":"celsius"}');
    expect(deltas.map((delta) => delta.delta).join("")).toBe(toolCall.input);
  });

  it("json protocol preserves canonical order for all emitted AI SDK stream events", async () => {
    const out = await runHermesJsonStream(fixture.progressiveChunks);

    assertCanonicalAiSdkEventOrder(out);
    assertCoreAiSdkEventCoverage(out);
  });

  it("json protocol emits progress before a delayed closing tag", async () => {
    const input = new TransformStream<
      LanguageModelV4StreamPart,
      LanguageModelV4StreamPart
    >();
    const out: LanguageModelV4StreamPart[] = [];
    const done = input.readable
      .pipeThrough(protocol.createStreamParser({ tools: fixture.tools }))
      .pipeTo(
        new WritableStream<LanguageModelV4StreamPart>({
          write(part) {
            out.push(part);
          },
        })
      );
    const writer = input.writable.getWriter();

    await writer.write({
      type: "text-delta",
      id: "1",
      delta:
        '<tool_call>{"name":"get_weather","arguments":{"location":"Seoul","unit":"celsius"}}',
    });
    await new Promise((resolve) => setTimeout(resolve, 0));

    const beforeClose = extractToolInputTimeline(out);
    expect(beforeClose.starts).toHaveLength(1);
    expect(beforeClose.deltas.map((delta) => delta.delta).join("")).toBe(
      '{"location":"Seoul","unit":"celsius"}'
    );
    expect(beforeClose.ends).toHaveLength(0);
    expect(out.some((part) => part.type === "tool-call")).toBe(false);

    await writer.write({
      type: "text-delta",
      id: "1",
      delta: "</tool_call>",
    });
    await writer.write({
      type: "finish",
      finishReason: stopFinishReason,
      usage: zeroUsage,
    });
    await writer.close();
    await done;

    const { starts, ends } = extractToolInputTimeline(out);
    const toolCall = out.find((part) => part.type === "tool-call") as {
      type: "tool-call";
      toolCallId: string;
      input: string;
    };
    expect(starts).toHaveLength(1);
    expect(ends).toHaveLength(1);
    expect(toolCall.toolCallId).toBe(starts[0].id);
    expect(toolCall.input).toBe('{"location":"Seoul","unit":"celsius"}');
  });

  it("json protocol force-completes tool input at finish when closing tag is missing", async () => {
    const out = await runHermesJsonStream(fixture.finishReconcileChunks);

    const { starts, ends } = extractToolInputTimeline(out);
    const toolCall = out.find((part) => part.type === "tool-call") as {
      type: "tool-call";
      toolCallId: string;
      input: string;
    };

    expect(starts).toHaveLength(1);
    expect(ends).toHaveLength(1);
    expect(toolCall).toBeTruthy();
    expect(toolCall.toolCallId).toBe(starts[0].id);
    expect(JSON.parse(toolCall.input)).toEqual({
      location: "Busan",
      unit: "celsius",
    });
  });

  it("json finish reconciliation does not leak partial end-tag text when recovery succeeds", async () => {
    const out = await runHermesJsonStream([
      '<tool_call>{"name":"get_weather","arguments":{"location":"Busan","unit":"celsius"}}',
      "</tool_",
    ]);

    const toolCall = out.find((part) => part.type === "tool-call") as
      | {
          type: "tool-call";
          toolName: string;
          input: string;
        }
      | undefined;
    const leakedText = out
      .filter((part) => part.type === "text-delta")
      .map((part) => (part as { delta: string }).delta)
      .join("");

    expect(toolCall).toBeTruthy();
    expect(toolCall?.toolName).toBe("get_weather");
    expect(JSON.parse(toolCall?.input ?? "{}")).toEqual({
      location: "Busan",
      unit: "celsius",
    });
    expect(leakedText).not.toContain("<tool_call>");
    expect(leakedText).not.toContain("</tool_");
  });

  it("json protocol rejects streamed arguments:null for object schemas", async () => {
    const onError = vi.fn();
    const out = await runProtocolTextDeltaStream({
      protocol,
      tools: fixture.tools,
      chunks: [
        '<tool_call>{"name":"get_weather","arguments":null',
        "}</tool_call>",
      ],
      options: { onError },
    });

    const { starts, deltas, ends } = extractToolInputTimeline(out);
    expect(starts).toHaveLength(0);
    expect(deltas).toHaveLength(0);
    expect(ends).toHaveLength(0);
    expect(out.find((part) => part.type === "tool-call")).toBeUndefined();
    expect(onError).toHaveBeenCalled();
  });

  it("json protocol rejects split null arguments for object schemas", async () => {
    const onError = vi.fn();
    const out = await runProtocolTextDeltaStream({
      protocol,
      tools: fixture.tools,
      chunks: [
        '<tool_call>{"name":"get_weather","arguments":n',
        "ull}</tool_call>",
      ],
      options: { onError },
    });

    const { starts, deltas, ends } = extractToolInputTimeline(out);
    expect(starts).toHaveLength(0);
    expect(deltas).toHaveLength(0);
    expect(ends).toHaveLength(0);
    expect(out.find((part) => part.type === "tool-call")).toBeUndefined();
    expect(onError).toHaveBeenCalled();
  });

  it("json protocol canonicalizes pretty-printed arguments progress before emitting deltas", async () => {
    const out = await runHermesJsonStream([
      '<tool_call>{"name":"get_weather","arguments":{\n  "location": "Seoul",',
      '\n  "unit": "celsius"\n}}</tool_call>',
    ]);

    const { starts, deltas, ends } = extractToolInputTimeline(out);
    const toolCall = out.find((part) => part.type === "tool-call") as {
      type: "tool-call";
      toolCallId: string;
      input: string;
    };

    expect(starts).toHaveLength(1);
    expect(ends).toHaveLength(1);
    expect(toolCall.input).toBe('{"location":"Seoul","unit":"celsius"}');
    expect(deltas.map((delta) => delta.delta)).toEqual([
      '{"location":"Seoul","unit":"celsius"}',
    ]);
    expect(deltas.map((delta) => delta.delta).join("")).toBe(toolCall.input);
  });

  it("json protocol does not emit tool-input deltas for incomplete outer JSON", async () => {
    const out = await runHermesJsonStream([
      '<tool_call>{"meta":{"msg":"{"},"name":"get_weather","arguments":{"location":"Seoul","unit":"celsius"}',
    ]);

    const { starts, deltas, ends } = extractToolInputTimeline(out);
    const leakedText = out
      .filter((part) => part.type === "text-delta")
      .map((part) => (part as { delta: string }).delta)
      .join("");

    expect(starts).toHaveLength(0);
    expect(ends).toHaveLength(0);
    expect(deltas).toHaveLength(0);
    expect(out.some((part) => part.type === "tool-call")).toBe(false);
    expect(leakedText).not.toContain("<tool_call>");
  });

  it("json malformed fixture does not leave dangling tool-input stream", async () => {
    const out = await runHermesJsonStream(fixture.malformedChunks);

    const { starts, ends } = extractToolInputTimeline(out);
    expect(starts.length).toBe(ends.length);
    expect(out.some((part) => part.type === "finish")).toBe(true);
  });

  it("closes open text and buffered partial tag when stream ends in flush without finish", async () => {
    const input = new TransformStream<
      LanguageModelV4StreamPart,
      LanguageModelV4StreamPart
    >();
    const out: LanguageModelV4StreamPart[] = [];
    const done = input.readable
      .pipeThrough(protocol.createStreamParser({ tools: fixture.tools }))
      .pipeTo(
        new WritableStream<LanguageModelV4StreamPart>({
          write(part) {
            out.push(part);
          },
        })
      );
    const writer = input.writable.getWriter();

    await writer.write({ type: "text-delta", id: "1", delta: "Hello <tool" });
    await writer.close();
    await done;

    const textStarts = out.filter((p) => p.type === "text-start");
    const textEnds = out.filter((p) => p.type === "text-end");
    const text = out
      .filter((p) => p.type === "text-delta")
      .map((p) => (p as { delta: string }).delta)
      .join("");

    expect(text).toBe("Hello <tool");
    expect(textStarts).toHaveLength(1);
    expect(textEnds).toHaveLength(1);
    expect((textEnds[0] as { id: string }).id).toBe(
      (textStarts[0] as { id: string }).id
    );
  });

  it("closes active tool-input before emitting raw fallback text on parse failure", async () => {
    const input = new TransformStream<
      LanguageModelV4StreamPart,
      LanguageModelV4StreamPart
    >();
    const out: LanguageModelV4StreamPart[] = [];
    const done = input.readable
      .pipeThrough(
        protocol.createStreamParser({
          tools: fixture.tools,
          options: { emitRawToolCallTextOnError: true },
        })
      )
      .pipeTo(
        new WritableStream<LanguageModelV4StreamPart>({
          write(part) {
            out.push(part);
          },
        })
      );
    const writer = input.writable.getWriter();

    // Complete JSON for an unlisted tool fires streaming progress before </tool_call>
    await writer.write({
      type: "text-delta",
      id: "1",
      delta: '<tool_call>{"name":"custom_tool","arguments":{"a":"1"}}',
    });
    await new Promise((resolve) => setTimeout(resolve, 0));

    // Trailing garbage breaks final parse and cannot be salvaged as a known tool
    await writer.write({
      type: "text-delta",
      id: "1",
      delta: " broken @@@</tool_call>",
    });
    await writer.write({
      type: "finish",
      finishReason: stopFinishReason,
      usage: zeroUsage,
    });
    await writer.close();
    await done;

    const toolInputEndIdx = out.findIndex((p) => p.type === "tool-input-end");
    const firstTextStartIdx = out.findIndex((p) => p.type === "text-start");
    expect(toolInputEndIdx).toBeGreaterThanOrEqual(0);
    expect(firstTextStartIdx).toBeGreaterThan(toolInputEndIdx);
  });

  it("opens a fresh tool-input lifecycle if final resolved toolName or input diverges from streamed progress", async () => {
    let callCount = 0;
    const parser = createHermesStreamParser({
      tools: fixture.tools,
      toolCallStart: "<tool_call>",
      toolCallEnd: "</tool_call>",
      resolveToolCall: () => {
        callCount += 1;
        if (callCount === 1) {
          return {
            ok: true,
            toolName: "get_weather",
            input: '{"location":"Seoul","unit":"celsius"}',
          };
        }
        return {
          ok: true,
          toolName: "get_time",
          input: '{"tz":"UTC"}',
        };
      },
    });
    const input = new TransformStream<
      LanguageModelV4StreamPart,
      LanguageModelV4StreamPart
    >();
    const out: LanguageModelV4StreamPart[] = [];
    const done = input.readable.pipeThrough(parser).pipeTo(
      new WritableStream<LanguageModelV4StreamPart>({
        write(part) {
          out.push(part);
        },
      })
    );
    const writer = input.writable.getWriter();

    // First chunk fires async streaming progress with get_weather / Seoul
    await writer.write({
      type: "text-delta",
      id: "1",
      delta:
        '<tool_call>{"name":"get_weather","arguments":{"location":"Seoul","unit":"celsius"}}',
    });
    await new Promise((resolve) => setTimeout(resolve, 0));

    // Closing tag resolves a diverged toolName and non-prefix-extending input
    await writer.write({
      type: "text-delta",
      id: "1",
      delta: "</tool_call>",
    });
    await writer.write({
      type: "finish",
      finishReason: stopFinishReason,
      usage: zeroUsage,
    });
    await writer.close();
    await done;

    const { starts, deltas, ends } = extractToolInputTimeline(out);
    const toolCall = out.find((p) => p.type === "tool-call") as {
      type: "tool-call";
      toolCallId: string;
      toolName: string;
      input: string;
    };

    expect(toolCall).toBeDefined();
    expect(toolCall.toolName).toBe("get_time");
    expect(toolCall.input).toBe('{"tz":"UTC"}');

    const matchingStart = starts.find((s) => s.id === toolCall.toolCallId);
    const matchingEnd = ends.find((e) => e.id === toolCall.toolCallId);
    const matchingInput = deltas
      .filter((d) => d.id === toolCall.toolCallId)
      .map((d) => d.delta)
      .join("");

    expect(matchingStart?.toolName).toBe(toolCall.toolName);
    expect(matchingEnd).toBeDefined();
    expect(matchingInput).toBe(toolCall.input);
    expect(starts).toHaveLength(2);
    expect(ends).toHaveLength(2);
    expect(toolCall.toolCallId).not.toBe(starts[0]?.id);
  });
});
