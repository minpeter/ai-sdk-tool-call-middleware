import type { LanguageModelV4FunctionTool } from "@ai-sdk/provider";
import { safeToolCallMetadataText } from "../../utils/primitives/protocol-utils";
import { recoverMarkupOnlyForeignToolCalls } from "../../utils/recovery/generated-text-json-recovery";
import { toolCallTextHasPrototypeSensitiveKey } from "../../utils/security/prototype-sensitive-keys";
import { shouldEmitRawToolCallTextOnError } from "../../utils/streaming/tool-input-streaming";
import type { ParserOptions } from "../protocol-interface";
import { extractShorthandToolNameFromRaw } from "./call-parsing";
import { SALVAGE_MARKUP_ONLY_TEXT_REGEX } from "./call-syntax";
import type { StreamController } from "./stream-types";

type FlushText = (controller: StreamController, text?: string) => void;

export function createQwenStreamFinishReporting({
  flushText,
  options,
  tools,
}: {
  flushText: FlushText;
  options?: ParserOptions;
  tools: LanguageModelV4FunctionTool[];
}) {
  /**
   * Cross-format salvage before dropping an unfinished tool_call block:
   * some models emit Hermes-style JSON payloads inside `<tool_call>` tags
   * regardless of the Qwen prompt (observed live on LiquidAI LFM2). The
   * shared recovery only fires when the block is nothing but resolvable
   * payloads plus markup remnants.
   */
  const trySalvageForeignFormatCalls = (
    controller: StreamController,
    rawToolCall: string
  ): boolean => {
    const calls = recoverMarkupOnlyForeignToolCalls(
      rawToolCall,
      tools,
      SALVAGE_MARKUP_ONLY_TEXT_REGEX
    );
    if (!calls) {
      return false;
    }
    for (const call of calls) {
      controller.enqueue({
        type: "tool-input-start",
        id: call.toolCallId,
        toolName: call.toolName,
      });
      if (call.input.length > 0) {
        controller.enqueue({
          type: "tool-input-delta",
          id: call.toolCallId,
          delta: call.input,
        });
      }
      controller.enqueue({ type: "tool-input-end", id: call.toolCallId });
      controller.enqueue(call);
    }
    return true;
  };

  const reportUnfinishedToolCallAtFinish = (
    controller: StreamController,
    rawToolCall: string,
    metadata: { toolCallId?: string; toolName?: string | null } = {}
  ) => {
    if (trySalvageForeignFormatCalls(controller, rawToolCall)) {
      return;
    }
    // Text with a prototype-sensitive key is never emitted.
    const shouldEmitRaw =
      shouldEmitRawToolCallTextOnError(options) &&
      !toolCallTextHasPrototypeSensitiveKey(rawToolCall);
    const toolName =
      metadata.toolName ?? extractShorthandToolNameFromRaw(rawToolCall);
    options?.onError?.(
      shouldEmitRaw
        ? "Could not complete streaming qwen3CoderProtocol XML tool call at finish; emitting original text."
        : "Could not complete streaming qwen3CoderProtocol XML tool call at finish.",
      {
        toolCall: safeToolCallMetadataText(rawToolCall),
        ...(metadata.toolCallId ? { toolCallId: metadata.toolCallId } : {}),
        ...(toolName ? { toolName } : {}),
        dropReason: "unfinished-tool-call",
      }
    );
    if (shouldEmitRaw) {
      flushText(controller, rawToolCall);
    }
  };

  return {
    reportUnfinishedToolCallAtFinish,
  };
}
