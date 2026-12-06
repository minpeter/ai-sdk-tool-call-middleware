import type { LanguageModelV4FunctionTool } from "@ai-sdk/provider";
import {
  safeToolCallMetadataError,
  safeToolCallMetadataText,
} from "../../utils/primitives/protocol-utils";
import { toolCallTextHasPrototypeSensitiveKey } from "../../utils/security/prototype-sensitive-keys";
import {
  emitBufferedToolInputProgressDelta,
  emitFailedBufferedToolInputLifecycle,
  emitFinalizedBufferedToolInputLifecycle,
  isPrototypeSensitiveToolCallInputError,
  shouldEmitRawToolCallTextOnError,
  stringifyToolInputWithSchema,
} from "../../utils/streaming/tool-input-streaming";
import type { ParserOptions } from "../protocol-interface";
import {
  buildSchemaParamNameMap,
  mergeArgsWithPartialParam,
  mergeParamValue,
  QWEN3CODER_TOOL_PARSER_STREAM_NAME_TAG_RE,
} from "./call-syntax";
import { sanitizePartialParamValueForProgress } from "./param-tag-closing";
import { parseQwen3CoderToolParserParamTagAt } from "./param-tag-parsing";
import { normalizeXmlTextValue } from "./param-tag-primitives";
import { parseCallContent } from "./stream-call-content";
import type { StreamController, StreamingCallState } from "./stream-types";
import type {
  Qwen3CoderParamValueKindOf,
  Qwen3CoderPartialProgressModeOf,
} from "./value-decoding";
import {
  createQwen3CoderParamAllowsArrayOf,
  createQwen3CoderParamValueKindOf,
  createQwen3CoderPartialProgressModeOf,
  hasPendingStrictRenameCandidate,
  mayCoerceUntypedParamValue,
  untypedParamValueKind,
} from "./value-decoding";

type FlushText = (controller: StreamController, text?: string) => void;

export function createQwenStreamCallLifecycle({
  flushText,
  options,
  tools,
}: {
  flushText: FlushText;
  options?: ParserOptions;
  tools: LanguageModelV4FunctionTool[];
}) {
  // Bounded by the tool set: one entry per resolved tool name per stream.
  const schemaParamNameCache = new Map<string, Map<string, string> | null>();
  const getSchemaParamNames = (
    toolName: string | null
  ): Map<string, string> | null => {
    if (!toolName) {
      return null;
    }
    let cached = schemaParamNameCache.get(toolName);
    if (cached === undefined) {
      cached = buildSchemaParamNameMap(toolName, tools);
      schemaParamNameCache.set(toolName, cached);
    }
    return cached;
  };

  const valueKindOfCache = new Map<string, Qwen3CoderParamValueKindOf>();
  const getValueKindOf = (
    toolName: string | null
  ): Qwen3CoderParamValueKindOf => {
    if (!toolName) {
      return untypedParamValueKind;
    }
    let cached = valueKindOfCache.get(toolName);
    if (cached === undefined) {
      cached = createQwen3CoderParamValueKindOf(toolName, tools);
      valueKindOfCache.set(toolName, cached);
    }
    return cached;
  };

  const allowArrayOfCache = new Map<string, (paramName: string) => boolean>();
  const getAllowArrayOf = (
    toolName: string | null
  ): ((paramName: string) => boolean) => {
    if (!toolName) {
      return () => true;
    }
    let cached = allowArrayOfCache.get(toolName);
    if (cached === undefined) {
      cached = createQwen3CoderParamAllowsArrayOf(toolName, tools);
      allowArrayOfCache.set(toolName, cached);
    }
    return cached;
  };

  const partialProgressModeCache = new Map<
    string,
    Qwen3CoderPartialProgressModeOf
  >();
  const getPartialProgressModeOf = (
    toolName: string
  ): Qwen3CoderPartialProgressModeOf => {
    let cached = partialProgressModeCache.get(toolName);
    if (cached === undefined) {
      cached = createQwen3CoderPartialProgressModeOf(toolName, tools);
      partialProgressModeCache.set(toolName, cached);
    }
    return cached;
  };

  const filterPartialParamForProgress = (
    toolName: string,
    partial: { name: string; value: string } | null
  ): { name: string; value: string } | null => {
    if (!partial) {
      return null;
    }
    const mode = getPartialProgressModeOf(toolName)(partial.name);
    if (mode === "defer") {
      return null;
    }
    if (mode === "untyped" && mayCoerceUntypedParamValue(partial.value)) {
      return null;
    }
    if (mode === "nullable-string" && "null".startsWith(partial.value.trim())) {
      return null;
    }
    return partial;
  };

  const getProgressHoldbackTags = (callState: StreamingCallState): string[] => {
    const extra: string[] = [`</${callState.endTagName}>`];
    const schemaParamNames = getSchemaParamNames(callState.toolName);
    if (schemaParamNames) {
      for (const nameLower of schemaParamNames.keys()) {
        extra.push(`<${nameLower}>`, `</${nameLower}>`);
      }
    }
    return extra;
  };
  const maybeEmitToolInputStart = (
    controller: StreamController,
    callState: StreamingCallState
  ) => {
    if (callState.hasEmittedStart) {
      return;
    }
    const { toolName } = callState;
    if (!toolName || toolName.trim().length === 0) {
      return;
    }
    flushText(controller);
    controller.enqueue({
      type: "tool-input-start",
      id: callState.toolCallId,
      toolName,
    });
    callState.hasEmittedStart = true;
  };

  const maybeEmitToolInputProgress = (
    _controller: StreamController,
    callState: StreamingCallState
  ) => {
    if (!callState.hasEmittedStart) {
      return;
    }
    const { toolName } = callState;
    if (!toolName) {
      return;
    }
    if (
      hasPendingStrictRenameCandidate(
        toolName,
        tools,
        Object.keys(callState.args)
      )
    ) {
      return;
    }
    const filteredPartial = filterPartialParamForProgress(
      toolName,
      sanitizePartialParamValueForProgress(
        callState.partialParam,
        getProgressHoldbackTags(callState)
      )
    );
    const argsForProgress = mergeArgsWithPartialParam(
      callState.args,
      filteredPartial,
      filteredPartial ? getAllowArrayOf(toolName)(filteredPartial.name) : true
    );
    let fullInput: string;
    try {
      fullInput = stringifyToolInputWithSchema({
        tools,
        toolName,
        args: argsForProgress,
      });
    } catch {
      return;
    }
    if (fullInput === "{}") {
      return;
    }
    emitBufferedToolInputProgressDelta({
      enqueue: (part) => {
        callState.pendingToolInputParts.push(part);
      },
      id: callState.toolCallId,
      state: callState,
      fullInput,
    });
  };

  /**
   * Whether a failed call's original text reaches the output: the fallback
   * option is on, the text is not hidden, and it holds no prototype-sensitive
   * key (emitFailedBufferedToolInputLifecycle redacts those). onError uses
   * this so its message says what was emitted.
   */
  const emitsRawTextOnError = (
    rawToolCallText: string | null,
    hidden = false
  ): boolean =>
    !hidden &&
    shouldEmitRawToolCallTextOnError(options) &&
    typeof rawToolCallText === "string" &&
    rawToolCallText.length > 0 &&
    !toolCallTextHasPrototypeSensitiveKey(rawToolCallText);

  const failUnresolvedStreamingCall = (params: {
    callState: StreamingCallState;
    controller: StreamController;
    fallbackToolName: string | null;
    rawToolCallText: string | null;
  }): false => {
    const { callState, controller, fallbackToolName, rawToolCallText } = params;
    const shouldEmitRaw = shouldEmitRawToolCallTextOnError(options);
    emitFailedBufferedToolInputLifecycle({
      bufferedParts: callState.pendingToolInputParts,
      controller,
      id: callState.toolCallId,
      emitRawToolCallTextOnError: shouldEmitRaw,
      endInputOnError: callState.hasEmittedStart,
      rawToolCallText,
      emitRawText: (rawText) => {
        flushText(controller, rawText);
      },
    });
    options?.onError?.(
      emitsRawTextOnError(rawToolCallText)
        ? "Could not resolve qwen3CoderProtocol tool name for tool call; emitting original text."
        : "Could not resolve qwen3CoderProtocol tool name for tool call",
      {
        toolCallId: callState.toolCallId,
        toolCall: safeToolCallMetadataText(rawToolCallText),
        toolName: callState.toolName ?? fallbackToolName ?? undefined,
        dropReason: "unresolved-tool-name",
      }
    );
    return false;
  };

  const failSensitiveStreamingCall = (params: {
    callState: StreamingCallState;
    controller: StreamController;
    rawToolCallText: string;
    resolvedToolName: string;
  }): false => {
    const { callState, controller, rawToolCallText, resolvedToolName } = params;
    const shouldEmitRaw = shouldEmitRawToolCallTextOnError(options);
    const error = new Error(
      "Tool call arguments contain prototype-sensitive keys"
    );
    emitFailedBufferedToolInputLifecycle({
      bufferedParts: callState.pendingToolInputParts,
      controller,
      id: callState.toolCallId,
      emitRawToolCallTextOnError: shouldEmitRaw,
      endInputOnError: callState.hasEmittedStart,
      hideBufferedInputOnError: true,
      rawToolCallText,
      emitRawText: (rawText) => {
        flushText(controller, rawText);
      },
    });
    // The buffered input and the raw text are always hidden here.
    options?.onError?.(
      "Could not process streaming qwen3CoderProtocol XML tool call.",
      {
        toolCallId: callState.toolCallId,
        toolCall: safeToolCallMetadataText(rawToolCallText),
        toolName: resolvedToolName,
        dropReason: "malformed-tool-call-body",
        error: safeToolCallMetadataError(error, rawToolCallText),
      }
    );
    return false;
  };

  const finalizeCall = (
    controller: StreamController,
    callState: StreamingCallState,
    fallbackToolName: string | null,
    rawToolCallText: string | null = null
  ): boolean => {
    const resolvedToolName = callState.toolName ?? fallbackToolName;
    if (!resolvedToolName || resolvedToolName.trim().length === 0) {
      return failUnresolvedStreamingCall({
        callState,
        controller,
        fallbackToolName,
        rawToolCallText,
      });
    }

    callState.toolName = resolvedToolName;

    if (
      rawToolCallText &&
      toolCallTextHasPrototypeSensitiveKey(rawToolCallText)
    ) {
      return failSensitiveStreamingCall({
        callState,
        controller,
        rawToolCallText,
        resolvedToolName,
      });
    }

    maybeEmitToolInputStart(controller, callState);
    maybeEmitToolInputProgress(controller, callState);

    let finalInput: string;
    try {
      finalInput = stringifyToolInputWithSchema({
        tools,
        toolName: resolvedToolName,
        args: callState.args,
      });
    } catch (error) {
      const hidden = isPrototypeSensitiveToolCallInputError(error);
      emitFailedBufferedToolInputLifecycle({
        bufferedParts: callState.pendingToolInputParts,
        controller,
        id: callState.toolCallId,
        emitRawToolCallTextOnError: shouldEmitRawToolCallTextOnError(options),
        endInputOnError: callState.hasEmittedStart,
        hideBufferedInputOnError: hidden,
        rawToolCallText,
        emitRawText: (rawText) => {
          flushText(controller, rawText);
        },
      });
      options?.onError?.(
        emitsRawTextOnError(rawToolCallText, hidden)
          ? "Could not process streaming qwen3CoderProtocol XML tool call; emitting original text."
          : "Could not process streaming qwen3CoderProtocol XML tool call.",
        {
          toolCallId: callState.toolCallId,
          toolCall: safeToolCallMetadataText(rawToolCallText),
          toolName: resolvedToolName,
          dropReason: "malformed-tool-call-body",
          error: safeToolCallMetadataError(error, rawToolCallText),
        }
      );
      return false;
    }
    emitFinalizedBufferedToolInputLifecycle({
      bufferedParts: callState.pendingToolInputParts,
      controller,
      id: callState.toolCallId,
      state: callState,
      toolName: resolvedToolName,
      finalInput,
      onMismatch: options?.onError,
    });
    return true;
  };

  /**
   * Drops a call the output ends inside of (cut inside a parameter) instead
   * of running it with a partial value. Generate drops it too.
   */
  const failTruncatedStreamingCall = (
    controller: StreamController,
    callState: StreamingCallState,
    rawToolCallText: string
  ): void => {
    emitFailedBufferedToolInputLifecycle({
      bufferedParts: callState.pendingToolInputParts,
      controller,
      id: callState.toolCallId,
      emitRawToolCallTextOnError: shouldEmitRawToolCallTextOnError(options),
      endInputOnError: callState.hasEmittedStart,
      rawToolCallText,
      emitRawText: (rawText) => {
        flushText(controller, rawText);
      },
    });
    options?.onError?.(
      emitsRawTextOnError(rawToolCallText)
        ? "Dropped a streaming qwen3CoderProtocol tool call cut off inside a parameter at finish; emitting original text."
        : "Dropped a streaming qwen3CoderProtocol tool call cut off inside a parameter at finish.",
      {
        toolCallId: callState.toolCallId,
        toolCall: safeToolCallMetadataText(rawToolCallText),
        ...(callState.toolName ? { toolName: callState.toolName } : {}),
        dropReason: "unfinished-tool-call",
      }
    );
  };

  const parseStreamingCallContent = (
    controller: StreamController,
    callState: StreamingCallState,
    content: string,
    allowEndOfString: boolean,
    atEnd = false
  ): string =>
    parseCallContent({
      callState,
      content,
      allowEndOfString,
      atEnd,
      nameTagRe: QWEN3CODER_TOOL_PARSER_STREAM_NAME_TAG_RE,
      normalizeXmlTextValue,
      parseParamTagAt: (text, lowerText, startIndex, parseOptions) =>
        parseQwen3CoderToolParserParamTagAt(text, lowerText, startIndex, {
          ...parseOptions,
          schemaParamNames: getSchemaParamNames(callState.toolName),
          valueKindOf: getValueKindOf(callState.toolName),
        }),
      mergeParamValue: (args, key, value) => {
        mergeParamValue(
          args,
          key,
          value,
          getAllowArrayOf(callState.toolName)(key)
        );
      },
      maybeEmitToolInputStart: () => {
        maybeEmitToolInputStart(controller, callState);
      },
      maybeEmitToolInputProgress: () => {
        maybeEmitToolInputProgress(controller, callState);
      },
    });

  return {
    failTruncatedStreamingCall,
    finalizeCall,
    maybeEmitToolInputStart,
    parseStreamingCallContent,
  };
}
