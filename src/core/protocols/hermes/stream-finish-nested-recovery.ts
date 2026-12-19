import type { LanguageModelV4StreamPart } from "@ai-sdk/provider";
import { logParseFailure } from "../../utils/diagnostics/debug";
import { generateId, generateToolCallId } from "../../utils/primitives/id";
import { safeToolCallMetadataText } from "../../utils/primitives/protocol-utils";
import { toolCallTextHasPrototypeSensitiveKey } from "../../utils/security/prototype-sensitive-keys";
import { shouldEmitRawToolCallTextOnError } from "../../utils/streaming/tool-input-streaming";
import {
  parseHermesGeneratedText,
  startsLikeRjsonToolCallBody,
} from "./generated-text";
import {
  closeTextBlock,
  closeToolInput,
  emitResolvedToolCall,
  tryRecoverIncompleteToolCall,
} from "./stream-lifecycle";
import type {
  StreamController,
  StreamState,
  TagProcessingContext,
} from "./streaming-progress";
import { extractStreamingToolCallProgress } from "./streaming-progress";

function emitPlainText(
  text: string,
  state: StreamState,
  controller: StreamController
) {
  if (text.length === 0) {
    return;
  }
  if (!state.currentTextId) {
    state.currentTextId = generateId();
    controller.enqueue({
      type: "text-start",
      id: state.currentTextId,
    } as LanguageModelV4StreamPart);
    state.hasEmittedTextStart = true;
  }
  controller.enqueue({
    type: "text-delta",
    id: state.currentTextId,
    delta: text,
  } as LanguageModelV4StreamPart);
}

/**
 * At stream finish, if an unclosed `<tool_call>` could not be recovered as a
 * single call (for example prose `<tool_call> Let's ...` whose unmatched
 * apostrophe kept the boundary scanner inside a single-quoted string until
 * EOF), replay its body once with `parseHermesGeneratedText` to recover any
 * closed `<tool_call>...</tool_call>` blocks that followed.
 */
export function tryRecoverNestedCallsAtFinish(
  context: TagProcessingContext
): boolean {
  const {
    state,
    controller,
    toolCallStart,
    toolCallEnd,
    tools,
    options,
    resolveToolCall: toolCallResolver,
  } = context;
  const trailingBuffer = state.buffer;
  const rawToolCallContent = `${state.currentToolCallJson}${trailingBuffer}`;
  if (
    !(
      rawToolCallContent.includes(toolCallStart) &&
      rawToolCallContent.includes(toolCallEnd)
    )
  ) {
    return false;
  }
  if (
    tryRecoverIncompleteToolCall(
      state,
      controller,
      toolCallStart,
      toolCallEnd,
      trailingBuffer,
      tools,
      toolCallResolver
    )
  ) {
    state.buffer = "";
    return true;
  }
  if (startsLikeRjsonToolCallBody(rawToolCallContent)) {
    return false;
  }

  const replayedParts = parseHermesGeneratedText({
    text: rawToolCallContent,
    tools,
    options: options ? { ...options, onError: undefined } : undefined,
    toolCallStart,
    toolCallEnd,
    resolveToolCall: toolCallResolver,
  });
  const firstCallIndex = replayedParts.findIndex(
    (part) => part.type === "tool-call"
  );
  if (firstCallIndex === -1) {
    return false;
  }

  const leadingText = replayedParts
    .slice(0, firstCallIndex)
    .filter((part) => part.type === "text")
    .map((part) => part.text)
    .join("");
  const droppedToolCall = `${toolCallStart}${leadingText}`;
  const shouldEmitRawFallback = shouldEmitRawToolCallTextOnError(options);
  const streamingToolCallId = state.activeToolInput?.id ?? generateToolCallId();
  const streamingToolName =
    state.activeToolInput?.toolName ??
    extractStreamingToolCallProgress(leadingText).toolName;

  logParseFailure({
    phase: "stream",
    reason:
      "Abandoning malformed streaming tool call at finish before nested calls",
    snippet: droppedToolCall,
  });
  closeTextBlock(state, controller);
  closeToolInput(state, controller);
  if (
    shouldEmitRawFallback &&
    !toolCallTextHasPrototypeSensitiveKey(droppedToolCall)
  ) {
    const errorId = generateId();
    controller.enqueue({
      type: "text-start",
      id: errorId,
    } as LanguageModelV4StreamPart);
    controller.enqueue({
      type: "text-delta",
      id: errorId,
      delta: droppedToolCall,
    } as LanguageModelV4StreamPart);
    controller.enqueue({
      type: "text-end",
      id: errorId,
    } as LanguageModelV4StreamPart);
  }
  options?.onError?.(
    shouldEmitRawFallback
      ? "Could not process malformed streaming JSON tool call before nested start; emitting original text."
      : "Could not process malformed streaming JSON tool call before nested start.",
    {
      toolCall: safeToolCallMetadataText(droppedToolCall),
      toolCallId: streamingToolCallId,
      toolName: streamingToolName,
      dropReason: "malformed-nested-tool-call",
    }
  );

  state.currentToolCallJson = "";
  state.isInsideToolCall = false;
  state.buffer = "";

  for (const part of replayedParts.slice(firstCallIndex)) {
    if (part.type === "tool-call") {
      closeTextBlock(state, controller);
      emitResolvedToolCall(state, controller, part.toolName, part.input);
    } else if (
      part.type === "text" &&
      part.text.length > 0 &&
      !toolCallTextHasPrototypeSensitiveKey(part.text)
    ) {
      emitPlainText(part.text, state, controller);
    }
  }
  return true;
}
