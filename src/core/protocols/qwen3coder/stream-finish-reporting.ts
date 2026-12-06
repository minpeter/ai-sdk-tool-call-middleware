import type { LanguageModelV4FunctionTool } from "@ai-sdk/provider";
import { safeToolCallMetadataText } from "../../utils/primitives/protocol-utils";
import { recoverMarkupOnlyForeignToolCalls } from "../../utils/recovery/generated-text-json-recovery";
import { toolCallTextHasPrototypeSensitiveKey } from "../../utils/security/prototype-sensitive-keys";
import {
  enqueueToolInputEndAndCall,
  shouldEmitRawToolCallTextOnError,
} from "../../utils/streaming/tool-input-streaming";
import type { ParserOptions } from "../protocol-interface";
import {
  extractShorthandToolNameFromRaw,
  parseQwen3CoderToolParserToolCallSegment,
} from "./call-parsing";
import {
  SALVAGE_MARKUP_ONLY_TEXT_REGEX,
  TOOL_CALL_CLOSE_RE,
} from "./call-syntax";
import { maskCdataSections } from "./cdata";
import {
  hasProseOutsideXmlCalls,
  serializeQwenToolParserCalls,
} from "./stream-salvage";
import type { StreamController, StreamingCallState } from "./stream-types";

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

  /**
   * Finish-time backstop: re-run the (variant-tolerant) generate-path parser
   * over the buffered tool_call markup before dropping it. This recovers
   * shapes the incremental state machine cannot stream, e.g. GLM-4.7's
   * `<tool_call>write_file` + schema-property parameter tags.
   */
  const trySalvageXmlToolCallAtFinish = (
    controller: StreamController,
    rawToolCall: string
  ): boolean => {
    const closed = TOOL_CALL_CLOSE_RE.test(maskCdataSections(rawToolCall));
    const synthetic = closed ? rawToolCall : `${rawToolCall}</tool_call>`;
    if (hasProseOutsideXmlCalls(synthetic, tools)) {
      return false;
    }
    const calls = parseQwen3CoderToolParserToolCallSegment(synthetic, tools, {
      atEnd: !closed,
    });
    const completeCalls = calls?.filter((call) => !call.truncated);
    if (!completeCalls || completeCalls.length === 0) {
      return false;
    }
    const serializedCalls = serializeQwenToolParserCalls(completeCalls, tools);
    if (!serializedCalls) {
      return false;
    }
    for (const call of serializedCalls) {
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
      enqueueToolInputEndAndCall({
        controller,
        id: call.toolCallId,
        toolName: call.toolName,
        input: call.input,
      });
    }
    return true;
  };

  const reportUnfinishedToolCallAtFinish = (
    controller: StreamController,
    rawToolCall: string,
    metadata: { toolCallId?: string; toolName?: string | null } = {}
  ) => {
    if (trySalvageXmlToolCallAtFinish(controller, rawToolCall)) {
      return;
    }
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

  const reportUnfinishedImplicitCallAtFinish = (
    controller: StreamController,
    rawCallText: string,
    callState: StreamingCallState
  ) => {
    const shouldEmitRaw =
      shouldEmitRawToolCallTextOnError(options) &&
      !toolCallTextHasPrototypeSensitiveKey(rawCallText);
    options?.onError?.(
      shouldEmitRaw
        ? "Could not complete streaming qwen3CoderProtocol call block at finish; emitting original text."
        : "Could not complete streaming qwen3CoderProtocol call block at finish.",
      {
        toolCall: safeToolCallMetadataText(rawCallText),
        toolCallId: callState.toolCallId,
        ...(callState.toolName ? { toolName: callState.toolName } : {}),
        dropReason: "unfinished-tool-call",
      }
    );
    if (shouldEmitRaw) {
      flushText(controller, rawCallText);
    }
  };

  return {
    reportUnfinishedImplicitCallAtFinish,
    reportUnfinishedToolCallAtFinish,
  };
}
