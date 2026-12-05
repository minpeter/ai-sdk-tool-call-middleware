import type { LanguageModelV4StreamPart } from "@ai-sdk/provider";
import { convertReadableStreamToArray } from "@ai-sdk/provider-utils/test";
import { describe, expect, it, vi } from "vitest";
import { yamlXmlProtocol } from "../../../../core/protocols/yaml-xml/protocol";
import {
  pipeWithTransformer,
  stopFinishReason,
  zeroUsage,
} from "../../../test-helpers";
import { basicTools } from "../parse-generated-text/shared";

describe("yamlXmlProtocol streaming error policy", () => {
  it("should suppress raw tool markup on YAML parse error by default", async () => {
    const onError = vi.fn();
    const protocol = yamlXmlProtocol();
    const transformer = protocol.createStreamParser({
      tools: basicTools,
      options: { onError },
    });
    const rs = new ReadableStream<LanguageModelV4StreamPart>({
      start(ctrl) {
        ctrl.enqueue({
          type: "text-delta",
          id: "1",
          delta: "<get_weather>\n[invalid: yaml:\n</get_weather>",
        });
        ctrl.enqueue({
          type: "finish",
          finishReason: stopFinishReason,
          usage: zeroUsage,
        });
        ctrl.close();
      },
    });

    const out = await convertReadableStreamToArray(
      pipeWithTransformer(rs, transformer)
    );
    const textDeltas = out
      .filter((c) => c.type === "text-delta")
      .map((c) => (c as { delta?: string }).delta ?? "")
      .join("");

    expect(textDeltas).not.toContain("<get_weather>");
    expect(textDeltas).not.toContain("</get_weather>");
    expect(onError).toHaveBeenCalled();
  });

  it("should allow raw fallback text when explicitly enabled", async () => {
    const protocol = yamlXmlProtocol();
    const transformer = protocol.createStreamParser({
      tools: basicTools,
      options: { emitRawToolCallTextOnError: true },
    });
    const rs = new ReadableStream<LanguageModelV4StreamPart>({
      start(ctrl) {
        ctrl.enqueue({
          type: "text-delta",
          id: "1",
          delta: "<get_weather>\n[invalid: yaml:\n</get_weather>",
        });
        ctrl.enqueue({
          type: "finish",
          finishReason: stopFinishReason,
          usage: zeroUsage,
        });
        ctrl.close();
      },
    });

    const out = await convertReadableStreamToArray(
      pipeWithTransformer(rs, transformer)
    );
    const textDeltas = out
      .filter((c) => c.type === "text-delta")
      .map((c) => (c as { delta?: string }).delta ?? "")
      .join("");

    expect(textDeltas).toContain("<get_weather>");
    expect(textDeltas).toContain("</get_weather>");
  });

  it("passes structured drop metadata when unclosed YAML tool call is not parseable at finish", async () => {
    const onError = vi.fn();
    const protocol = yamlXmlProtocol();
    const transformer = protocol.createStreamParser({
      tools: basicTools,
      options: { onError },
    });
    const rs = new ReadableStream<LanguageModelV4StreamPart>({
      start(ctrl) {
        ctrl.enqueue({
          type: "text-delta",
          id: "1",
          delta: "<get_weather>\n[invalid: yaml:",
        });
        ctrl.enqueue({
          type: "finish",
          finishReason: stopFinishReason,
          usage: zeroUsage,
        });
        ctrl.close();
      },
    });

    await convertReadableStreamToArray(pipeWithTransformer(rs, transformer));

    const finishErrorCall = onError.mock.calls.find(([message]) =>
      String(message).includes("Could not complete streaming YAML tool call")
    );
    expect(finishErrorCall).toBeDefined();
    const metadata = finishErrorCall?.[1];
    expect(metadata).toMatchObject({
      toolName: "get_weather",
      dropReason: "unfinished-tool-call",
    });
    expect(typeof metadata?.toolCallId).toBe("string");
    expect(metadata?.toolCall).toContain("<get_weather>");
  });

  // The output ended inside the last value (no line break after it), so the
  // value may be cut: no call is emitted (truncation policy).
  it("drops a tool call cut off inside its last value at finish", async () => {
    const onError = vi.fn();
    const protocol = yamlXmlProtocol();
    const transformer = protocol.createStreamParser({
      tools: basicTools,
      options: { onError },
    });
    const rs = new ReadableStream<LanguageModelV4StreamPart>({
      start(ctrl) {
        ctrl.enqueue({
          type: "text-delta",
          id: "1",
          delta: "<get_weather>\nlocation: Incomplete",
        });
        ctrl.enqueue({
          type: "finish",
          finishReason: stopFinishReason,
          usage: zeroUsage,
        });
        ctrl.close();
      },
    });

    const out = await convertReadableStreamToArray(
      pipeWithTransformer(rs, transformer)
    );
    expect(out.filter((c) => c.type === "tool-call")).toHaveLength(0);
    expect(
      out
        .filter((c) => c.type === "text-delta")
        .map((c) => (c as { delta: string }).delta)
        .join("")
    ).toBe("");
    expect(onError).toHaveBeenCalledWith(
      expect.stringContaining("Could not complete streaming YAML tool call"),
      expect.objectContaining({
        toolName: "get_weather",
        dropReason: "unfinished-tool-call",
      })
    );
    expect(
      protocol
        .parseGeneratedText({
          text: "<get_weather>\nlocation: Incomplete",
          tools: basicTools,
        })
        .filter((c) => c.type === "tool-call")
    ).toHaveLength(0);
  });

  it("completes a tool call missing only its closing tag at finish", async () => {
    const protocol = yamlXmlProtocol();
    const transformer = protocol.createStreamParser({ tools: basicTools });
    const rs = new ReadableStream<LanguageModelV4StreamPart>({
      start(ctrl) {
        ctrl.enqueue({
          type: "text-delta",
          id: "1",
          delta: "<get_weather>\nlocation: Complete\n",
        });
        ctrl.enqueue({
          type: "finish",
          finishReason: stopFinishReason,
          usage: zeroUsage,
        });
        ctrl.close();
      },
    });

    const out = await convertReadableStreamToArray(
      pipeWithTransformer(rs, transformer)
    );
    const toolCalls = out.filter((c) => c.type === "tool-call");
    expect(toolCalls).toHaveLength(1);
    expect((toolCalls[0] as { toolName: string }).toolName).toBe("get_weather");
    expect(JSON.parse((toolCalls[0] as { input: string }).input)).toEqual({
      location: "Complete",
    });
  });
});
