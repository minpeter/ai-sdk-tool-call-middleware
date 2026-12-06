import type {
  LanguageModelV4FunctionTool,
  LanguageModelV4StreamPart,
} from "@ai-sdk/provider";
import { parse } from "../../../rxml";
import { readRawStringValuePrefix } from "../../../rxml/utils/raw-text";
import { generateToolCallId } from "../../utils/primitives/id";
import {
  createFlushTextHandler,
  extractToolNames,
  safeToolCallMetadataError,
  safeToolCallMetadataText,
} from "../../utils/primitives/protocol-utils";
import { createStreamJsonRecoveryTransform } from "../../utils/recovery/stream-json-recovery";
import { toolCallTextHasPrototypeSensitiveKey } from "../../utils/security/prototype-sensitive-keys";
import { isSideChannelStreamPart } from "../../utils/streaming/side-channel-stream-part";
import {
  emitFailedBufferedToolInputLifecycle,
  emitFinalizedBufferedToolInputLifecycle,
  enqueueToolInputEndAndCall,
  isPrototypeSensitiveToolCallInputError,
  shouldEmitRawToolCallTextOnError,
  stringifyToolInputWithSchema,
} from "../../utils/streaming/tool-input-streaming";
import type { ParserOptions } from "../protocol-interface";
import { parseMorphXmlGeneratedText } from "./generated-text";
import {
  findPotentialLinePrefixedToolCallStart,
  findStreamingLinePrefixedToolCall,
} from "./line-prefixed-tool-call";
import { parseXmlContentForStreamProgressWithMeta } from "./stream-progress";
import {
  emitMorphToolInputProgressDelta,
  foldInertRegionIntoStreamingValue,
  getMorphToolSchema,
  handleStreamingToolCallEnd,
  isEmptyMorphToolInputProgress,
  STREAMING_VALUE_EMIT_INTERVAL,
  scanAppendedRegionForStructuralChars,
} from "./stream-progress-buffering";
import type {
  LazyToolContent,
  StreamingToolCallState,
} from "./stream-state-machine";
import {
  appendToolCallContent,
  createProcessBufferHandler,
  createStreamingToolCallState,
  getToolCallContent,
} from "./stream-state-machine";
import {
  unclosedToolBodyEnding,
  withoutPartialClosingTag,
} from "./tool-body-ending";
import {
  findPotentialToolTagStart,
  findToolCallsWithFallbacks,
} from "./tool-call-finder";

export function createMorphXmlStreamParser({
  tools,
  options,
  parseOptions,
}: {
  tools: LanguageModelV4FunctionTool[];
  options?: ParserOptions;
  parseOptions: Record<string, unknown>;
}): TransformStream<LanguageModelV4StreamPart, LanguageModelV4StreamPart> {
  const toolNames = extractToolNames(tools);
  let buffer = "";
  let currentToolCall: StreamingToolCallState | null = null;
  let currentTextId: string | null = null;
  let hasEmittedTextStart = false;

  const flushText = createFlushTextHandler(
    () => currentTextId,
    (newId: string | null) => {
      currentTextId = newId;
    },
    () => hasEmittedTextStart,
    (value: boolean) => {
      hasEmittedTextStart = value;
    }
  );

  const emitToolInputStart = (
    controller: TransformStreamDefaultController<LanguageModelV4StreamPart>,
    toolName: string
  ): StreamingToolCallState => {
    flushText(controller);
    const next = createStreamingToolCallState(toolName, generateToolCallId());
    controller.enqueue({
      type: "tool-input-start",
      id: next.toolCallId,
      toolName,
    });
    return next;
  };

  const emitCachedToolInputProgress = (
    controller: TransformStreamDefaultController<LanguageModelV4StreamPart>,
    toolCall: StreamingToolCallState,
    toolContent: LazyToolContent
  ) => {
    const cached = toolCall.lastProgressFullInput;
    if (cached == null) {
      return;
    }
    if (cached === "{}" && toolContent.get().trim().length === 0) {
      return;
    }
    emitMorphToolInputProgressDelta({
      controller,
      toolCall,
      fullInput: cached,
      getToolContent: toolContent.get,
    });
  };

  const tryIncrementalProgressShortcut = (
    toolCall: StreamingToolCallState,
    toolContent: LazyToolContent
  ): boolean => {
    const prevLength = toolCall.lastProgressContentLength;
    if (
      toolCall.lastProgressTrailingStringTag == null ||
      prevLength == null ||
      toolContent.length < prevLength
    ) {
      return false;
    }

    const tail = toolContent.appendedTail;
    const tailStart = toolContent.length - (tail?.length ?? 0);
    const useTail = tail !== undefined && tailStart <= prevLength;
    const inspected = useTail ? tail : toolContent.get();
    const inspectedStart = useTail ? tailStart : 0;
    const { lastBareGtIndex, structural } =
      scanAppendedRegionForStructuralChars({
        from: prevLength,
        inspected,
        inspectedStart,
        pendingOpenAngle: toolCall.lastProgressPendingOpenAngle,
        to: toolContent.length,
      });
    if (structural) {
      return false;
    }

    foldInertRegionIntoStreamingValue({
      inspected,
      inspectedStart,
      prevLength,
      to: toolContent.length,
      toolCall,
    });

    toolCall.lastProgressContentLength = toolContent.length;
    if (lastBareGtIndex !== -1) {
      toolCall.lastProgressGtIndex = lastBareGtIndex;
    }
    return true;
  };

  const maybeEmitStreamingValueProgress = (
    controller: TransformStreamDefaultController<LanguageModelV4StreamPart>,
    toolCall: StreamingToolCallState,
    lazyContent: LazyToolContent
  ): boolean => {
    if (
      toolCall.streamingValueBodyStart === null ||
      toolCall.streamingValueArgsBase === null ||
      toolCall.lastProgressTrailingStringTag === null
    ) {
      return false;
    }
    if (lazyContent.length < toolCall.streamingValueNextEmitLength) {
      return true;
    }
    toolCall.streamingValueNextEmitLength =
      lazyContent.length + STREAMING_VALUE_EMIT_INTERVAL;

    let candidate: string;
    try {
      candidate = stringifyToolInputWithSchema({
        toolName: toolCall.name,
        args: {
          ...toolCall.streamingValueArgsBase,
          // Only the part the final value is sure to start with: text from
          // the first entity on waits until the value is known to be raw
          // (or fully escaped) or ends.
          [toolCall.lastProgressTrailingStringTag]: readRawStringValuePrefix(
            toolCall.streamingValue
          ),
        },
        tools,
      });
    } catch {
      return true;
    }
    emitMorphToolInputProgressDelta({
      controller,
      toolCall,
      fullInput: candidate,
      getToolContent: lazyContent.get,
    });
    return true;
  };

  const emitToolInputProgress = (
    controller: TransformStreamDefaultController<LanguageModelV4StreamPart>,
    toolCall: StreamingToolCallState,
    lazyContent: LazyToolContent
  ) => {
    if (tryIncrementalProgressShortcut(toolCall, lazyContent)) {
      if (!maybeEmitStreamingValueProgress(controller, toolCall, lazyContent)) {
        emitCachedToolInputProgress(controller, toolCall, lazyContent);
      }
      return;
    }

    const toolContent = lazyContent.get();
    const progressGtIndex = toolContent.lastIndexOf(">");
    const progressContentLength = toolContent.length;
    if (
      toolCall.lastProgressGtIndex === progressGtIndex &&
      toolCall.lastProgressContentLength === progressContentLength
    ) {
      emitCachedToolInputProgress(controller, toolCall, lazyContent);
      return;
    }

    const toolSchema = getMorphToolSchema(tools, toolCall.name);
    const { fullInput, trailingStringTag, trailingValueStreaming } =
      parseXmlContentForStreamProgressWithMeta({
        toolContent,
        toolName: toolCall.name,
        toolSchema,
        parseOptions,
        tools,
      });
    toolCall.lastProgressGtIndex = progressGtIndex;
    toolCall.lastProgressContentLength = progressContentLength;
    toolCall.lastProgressFullInput = fullInput;
    toolCall.lastProgressTrailingStringTag = trailingStringTag;
    toolCall.lastProgressPendingOpenAngle =
      toolContent.lastIndexOf("<") > progressGtIndex;
    if (trailingValueStreaming) {
      toolCall.streamingValueArgsBase = trailingValueStreaming.argsBase;
      toolCall.streamingValueBodyStart = trailingValueStreaming.bodyStart;
      toolCall.streamingValue = toolContent.slice(
        trailingValueStreaming.bodyStart
      );
      toolCall.streamingValueNextEmitLength =
        toolContent.length + STREAMING_VALUE_EMIT_INTERVAL;
    } else {
      toolCall.streamingValueArgsBase = null;
      toolCall.streamingValueBodyStart = null;
      toolCall.streamingValue = "";
      toolCall.streamingValueNextEmitLength = 0;
    }
    if (
      fullInput == null ||
      isEmptyMorphToolInputProgress(toolContent, fullInput)
    ) {
      return;
    }
    emitMorphToolInputProgressDelta({
      controller,
      toolCall,
      fullInput,
      getToolContent: () => toolContent,
    });
  };

  const replayGeneratedText = (
    controller: TransformStreamDefaultController<LanguageModelV4StreamPart>,
    text: string
  ) => {
    const replayed = parseMorphXmlGeneratedText({
      text,
      tools,
      options,
      parseOptions,
    });
    for (const part of replayed) {
      if (part.type === "text") {
        if (!toolCallTextHasPrototypeSensitiveKey(part.text)) {
          flushText(controller, part.text);
        }
        continue;
      }
      if (part.type !== "tool-call") {
        continue;
      }
      flushText(controller);
      controller.enqueue({
        type: "tool-input-start",
        id: part.toolCallId,
        toolName: part.toolName,
      });
      if (part.input.length > 0) {
        controller.enqueue({
          type: "tool-input-delta",
          id: part.toolCallId,
          delta: part.input,
        });
      }
      enqueueToolInputEndAndCall({
        controller,
        id: part.toolCallId,
        toolName: part.toolName,
        input: part.input,
      });
    }
  };

  const replayUnclosedOuterWithInnerClosedCalls = (
    controller: TransformStreamDefaultController<LanguageModelV4StreamPart>,
    toolCall: StreamingToolCallState,
    unclosedContent: string
  ) => {
    const rawOuter = `<${toolCall.name}>${unclosedContent}`;
    emitFailedBufferedToolInputLifecycle({
      bufferedParts: toolCall.pendingToolInputParts,
      controller,
      id: toolCall.toolCallId,
      emitRawToolCallTextOnError: false,
      endInputOnError: toolCall.hasEmittedStart,
      hideBufferedInputOnError: true,
    });
    replayGeneratedText(controller, rawOuter);
  };

  const finalizeFallbackClosedOuter = (
    controller: TransformStreamDefaultController<LanguageModelV4StreamPart>,
    outer: StreamingToolCallState,
    unclosedContent: string,
    rawOuter: string,
    fallbackCalls: ReturnType<typeof findToolCallsWithFallbacks>["toolCalls"]
  ) => {
    const [firstClosed] = fallbackCalls;
    if (
      firstClosed &&
      !firstClosed.unclosed &&
      firstClosed.startIndex === 0 &&
      firstClosed.toolName === outer.name
    ) {
      handleStreamingToolCallEnd({
        toolContent: firstClosed.content,
        currentToolCall: outer,
        tools,
        options,
        ctrl: controller,
        flushText,
        parseOptions,
      });
      const remainder = rawOuter.slice(firstClosed.endIndex);
      if (remainder.length > 0) {
        replayGeneratedText(controller, remainder);
      }
      return;
    }
    replayUnclosedOuterWithInnerClosedCalls(controller, outer, unclosedContent);
  };

  const finalizeUnclosedToolCall = (
    controller: TransformStreamDefaultController<LanguageModelV4StreamPart>
  ) => {
    if (!currentToolCall) {
      return;
    }

    if (buffer.length > 0) {
      appendToolCallContent(currentToolCall, buffer);
      buffer = "";
    }
    const unclosedContent = getToolCallContent(currentToolCall);
    const rawOuter = `<${currentToolCall.name}>${unclosedContent}`;
    const { toolCalls: fallbackCalls } = findToolCallsWithFallbacks(
      rawOuter,
      tools
    );
    const outerIsSoleKeptCall =
      fallbackCalls.length === 1 &&
      fallbackCalls[0]?.unclosed === true &&
      fallbackCalls[0].startIndex === 0 &&
      fallbackCalls[0].toolName === currentToolCall.name;
    if (!outerIsSoleKeptCall) {
      const outer = currentToolCall;
      buffer = "";
      currentToolCall = null;
      finalizeFallbackClosedOuter(
        controller,
        outer,
        unclosedContent,
        rawOuter,
        fallbackCalls
      );
      return;
    }
    emitToolInputProgress(controller, currentToolCall, {
      length: unclosedContent.length,
      get: () => unclosedContent,
    });
    const parseConfig = {
      ...parseOptions,
      onError:
        options?.onError ??
        (parseOptions as { onError?: ParserOptions["onError"] } | undefined)
          ?.onError,
    };

    const toolSchema = getMorphToolSchema(tools, currentToolCall.name);
    flushText(controller);
    // Same rule as the generate path: keep the call only when every argument
    // element was closed and only the tool's closing tag is missing; a value
    // cut off at finish never becomes a call.
    const ending = unclosedToolBodyEnding(
      unclosedContent,
      currentToolCall.name,
      toolSchema
    );
    if (ending === "text") {
      // Text around the tag: prose mentioning the tool, not a call. As in
      // generate, it stays text and nothing is reported.
      emitFailedBufferedToolInputLifecycle({
        bufferedParts: currentToolCall.pendingToolInputParts,
        controller,
        id: currentToolCall.toolCallId,
        emitRawToolCallTextOnError: true,
        endInputOnError: currentToolCall.hasEmittedStart,
        rawToolCallText: `<${currentToolCall.name}>${unclosedContent}`,
        emitRawText: (rawText) => {
          flushText(controller, rawText);
        },
      });
      buffer = "";
      currentToolCall = null;
      return;
    }
    try {
      if (ending !== "complete") {
        throw new Error(
          "XML tool call ended before its last argument was closed."
        );
      }
      const parsedResult = parse(
        withoutPartialClosingTag(unclosedContent, currentToolCall.name),
        toolSchema,
        parseConfig
      );
      const finalInput = stringifyToolInputWithSchema({
        toolName: currentToolCall.name,
        args: parsedResult,
        tools,
      });
      emitFinalizedBufferedToolInputLifecycle({
        bufferedParts: currentToolCall.pendingToolInputParts,
        controller,
        id: currentToolCall.toolCallId,
        state: currentToolCall,
        toolName: currentToolCall.name,
        finalInput,
        onMismatch: options?.onError,
      });
    } catch (error) {
      const unfinishedContent = `<${currentToolCall.name}>${unclosedContent}`;
      const emitRawFallback = shouldEmitRawToolCallTextOnError(options);
      emitFailedBufferedToolInputLifecycle({
        bufferedParts: currentToolCall.pendingToolInputParts,
        controller,
        id: currentToolCall.toolCallId,
        emitRawToolCallTextOnError: emitRawFallback,
        endInputOnError: currentToolCall.hasEmittedStart,
        hideBufferedInputOnError: isPrototypeSensitiveToolCallInputError(error),
        rawToolCallText: unfinishedContent,
        emitRawText: (rawText) => {
          flushText(controller, rawText);
        },
      });
      options?.onError?.(
        "Could not complete streaming XML tool call at finish.",
        {
          toolCall: safeToolCallMetadataText(unfinishedContent),
          toolCallId: currentToolCall.toolCallId,
          toolName: currentToolCall.name,
          dropReason: "unfinished-tool-call",
          error: safeToolCallMetadataError(error, unfinishedContent),
        }
      );
    }

    buffer = "";
    currentToolCall = null;
  };

  const processBuffer = createProcessBufferHandler({
    getBuffer: () => buffer,
    setBuffer: (newBuffer: string) => {
      buffer = newBuffer;
    },
    getCurrentToolCall: () => currentToolCall,
    setCurrentToolCall: (newToolCall: StreamingToolCallState | null) => {
      currentToolCall = newToolCall;
    },
    tools,
    parserOptions: options,
    toolNames,
    flushText,
    parseOptions,
    emitToolInputProgress,
    emitToolInputStart,
    findPotentialToolTagStart,
    findLinePrefixedToolCall: (text, _toolNames, allowAtBufferEnd) =>
      findStreamingLinePrefixedToolCall(text, tools, allowAtBufferEnd),
    findPotentialLinePrefixedToolCallStart,
    handleStreamingToolCallEnd,
  });

  const stream = new TransformStream<
    LanguageModelV4StreamPart,
    LanguageModelV4StreamPart
  >({
    transform(chunk, controller) {
      if (chunk.type === "finish") {
        processBuffer(controller, true);
        if (currentToolCall) {
          finalizeUnclosedToolCall(controller);
        } else if (buffer) {
          flushText(controller, buffer);
          buffer = "";
        }
        flushText(controller);
        controller.enqueue(chunk);
        return;
      }

      if (chunk.type === "text-start" || chunk.type === "text-end") {
        return;
      }

      if (isSideChannelStreamPart(chunk)) {
        controller.enqueue(chunk);
        return;
      }

      if (chunk.type !== "text-delta") {
        if (
          !currentToolCall &&
          buffer &&
          findPotentialLinePrefixedToolCallStart(buffer, toolNames) === -1
        ) {
          flushText(controller, buffer);
          buffer = "";
        }
        controller.enqueue(chunk);
        return;
      }

      const textContent = (chunk as unknown as { delta?: string }).delta ?? "";
      buffer += textContent;
      processBuffer(controller);
    },
    flush(controller) {
      processBuffer(controller, true);
      if (currentToolCall) {
        finalizeUnclosedToolCall(controller);
      } else if (buffer) {
        flushText(controller, buffer);
        buffer = "";
      }
      if (currentTextId && hasEmittedTextStart) {
        controller.enqueue({
          type: "text-end",
          id: currentTextId,
        });
        hasEmittedTextStart = false;
        currentTextId = null;
      }
    },
  });

  if (tools.length === 0) {
    return stream;
  }
  const recovery = createStreamJsonRecoveryTransform({ tools });
  return {
    writable: stream.writable,
    readable: stream.readable.pipeThrough(recovery),
  } as TransformStream<LanguageModelV4StreamPart, LanguageModelV4StreamPart>;
}
