import type { LanguageModelV4FunctionTool } from "@ai-sdk/provider";
import { generateToolCallId } from "../../utils/primitives/id";
import { shouldEmitRawToolCallTextOnError } from "../../utils/streaming/tool-input-streaming";
import type { ParserOptions } from "../protocol-interface";
import {
  buildSchemaParamNameMap,
  normalizeToolCallInnerOpenVariants,
  QWEN3CODER_TOOL_PARSER_STREAM_CALL_OPEN_START_RE,
  QWEN3CODER_TOOL_PARSER_STREAM_NAME_OR_PARAM_SIGNAL_RE,
  TOOL_CALL_CLOSE_RE,
} from "./call-syntax";
import { maskCdataSections } from "./cdata";
import type {
  StreamController,
  StreamingCallState,
  ToolCallContainerState,
} from "./stream-types";

export interface QwenStreamMutableState {
  buffer: string;
  implicitCall: StreamingCallState | null;
  toolCall: ToolCallContainerState | null;
}

export interface QwenStreamFinishReconcilerDeps {
  consumeCall: (
    controller: StreamController,
    callState: StreamingCallState,
    delta: string,
    outerNameAttr: string | null
  ) => { done: boolean; remainder: string };
  disableScanDeferral: () => void;
  drainStarts: (controller: StreamController) => void;
  finalizeCallAtFinish: (
    controller: StreamController,
    callState: StreamingCallState,
    outerNameAttr: string | null,
    rawText?: string
  ) => {
    ok: boolean;
    rawTrailingText: string;
    trailingText: string;
    truncated?: true;
  };
  flushRecoveredBufferText: (
    controller: StreamController,
    text: string,
    edges?: { leading: boolean; trailing: boolean }
  ) => void;
  flushRecoveredTrailingText: (
    controller: StreamController,
    callState: StreamingCallState,
    trailingText: string
  ) => void;
  flushSafeTextPrefix: (controller: StreamController) => void;
  flushText: (controller: StreamController, text?: string) => void;
  isTextAtSegmentStart: () => boolean;
  markCallEnd: () => void;
  options?: ParserOptions;
  processToolCall: (controller: StreamController) => void;
  reportUnfinishedToolCallAtFinish: (
    controller: StreamController,
    raw: string,
    meta: { toolCallId?: string; toolName?: string | null }
  ) => void;
  stripLeadingToolCallCloseTagsFromBuffer: () => void;
  tools: LanguageModelV4FunctionTool[];
}

const LEADING_OPEN_TAG_NAME_RE = /^<\s*([A-Za-z_][\w.:-]*)\b/;

function isMarkupOnlySchemaParamBody(
  innerBuffer: string,
  outerNameAttr: string | null,
  tools: LanguageModelV4FunctionTool[]
): boolean {
  if (!outerNameAttr) {
    return false;
  }
  const trimmed = innerBuffer.trim();
  if (!(trimmed.startsWith("<") && trimmed.endsWith(">"))) {
    return false;
  }
  const openName = LEADING_OPEN_TAG_NAME_RE.exec(trimmed)?.[1]?.toLowerCase();
  if (!openName) {
    return false;
  }
  return buildSchemaParamNameMap(outerNameAttr, tools)?.has(openName) ?? false;
}

function classifyUnknownToolCallAtFinish(
  toolCall: ToolCallContainerState,
  tools: LanguageModelV4FunctionTool[]
): void {
  toolCall.innerBuffer = normalizeToolCallInnerOpenVariants(
    toolCall.innerBuffer,
    tools
  );
  const callMatch = QWEN3CODER_TOOL_PARSER_STREAM_CALL_OPEN_START_RE.exec(
    toolCall.innerBuffer
  );
  const signalMatch =
    QWEN3CODER_TOOL_PARSER_STREAM_NAME_OR_PARAM_SIGNAL_RE.exec(
      toolCall.innerBuffer
    );
  if (
    callMatch &&
    (!signalMatch || (callMatch.index ?? 0) < (signalMatch.index ?? 0))
  ) {
    toolCall.mode = "multi";
  } else if (
    signalMatch ||
    isMarkupOnlySchemaParamBody(
      toolCall.innerBuffer,
      toolCall.outerNameAttr,
      tools
    )
  ) {
    toolCall.mode = "single";
    toolCall.activeCall = {
      endTagName: "tool_call",
      toolCallId: generateToolCallId(),
      toolName: toolCall.outerNameAttr,
      hasEmittedStart: false,
      partialParam: null,
      emittedInput: "",
      pendingToolInputParts: [],
      raw: toolCall.outerOpenTag,
      args: Object.create(null) as Record<string, unknown>,
      buffer: "",
    };
  }
}

/**
 * Text left in a container call at finish is part of the `<tool_call>`
 * (generate's segment swallows it) up to the container's close tag; only
 * what follows that close is prose.
 */
function textAfterToolCallClose(trailingText: string): string {
  const close = TOOL_CALL_CLOSE_RE.exec(maskCdataSections(trailingText));
  return close ? trailingText.slice(close.index + close[0].length) : "";
}

function finalizeActiveContainerCallAtFinish(
  controller: StreamController,
  toolCall: ToolCallContainerState,
  activeCall: StreamingCallState,
  deps: QwenStreamFinishReconcilerDeps
): void {
  // A lone call's raw text is the whole container, wrapper included.
  const result = deps.finalizeCallAtFinish(
    controller,
    activeCall,
    toolCall.outerNameAttr,
    toolCall.emittedToolCallCount === 0 ? toolCall.raw : activeCall.raw
  );
  if (result.truncated) {
    return;
  }
  if (result.ok) {
    toolCall.emittedToolCallCount += 1;
  }
  const shouldFlushTrailingText =
    result.ok || !shouldEmitRawToolCallTextOnError(deps.options);
  const trailingText = textAfterToolCallClose(result.rawTrailingText);
  if (shouldFlushTrailingText && trailingText.length > 0) {
    deps.flushRecoveredTrailingText(controller, activeCall, trailingText);
  }
  if (!result.ok && toolCall.emittedToolCallCount === 0) {
    deps.reportUnfinishedToolCallAtFinish(controller, toolCall.raw, {
      toolCallId: activeCall.toolCallId,
      ...(activeCall.toolName ? { toolName: activeCall.toolName } : {}),
    });
  }
}

function reconcileOpenToolCallAtFinish(
  controller: StreamController,
  state: QwenStreamMutableState,
  deps: QwenStreamFinishReconcilerDeps
): void {
  deps.processToolCall(controller);
  const { toolCall } = state;
  if (!toolCall) {
    return;
  }

  if (toolCall.mode === "unknown") {
    classifyUnknownToolCallAtFinish(toolCall, deps.tools);
  }

  if (toolCall.mode === "single" && toolCall.activeCall) {
    toolCall.activeCall.buffer += toolCall.innerBuffer;
    toolCall.innerBuffer = "";
    finalizeActiveContainerCallAtFinish(
      controller,
      toolCall,
      toolCall.activeCall,
      deps
    );
  } else if (toolCall.mode === "multi") {
    if (toolCall.activeCall) {
      finalizeActiveContainerCallAtFinish(
        controller,
        toolCall,
        toolCall.activeCall,
        deps
      );
      toolCall.activeCall = null;
    } else if (toolCall.emittedToolCallCount === 0) {
      deps.reportUnfinishedToolCallAtFinish(controller, toolCall.raw, {
        toolName: toolCall.outerNameAttr,
      });
    }
  } else {
    deps.reportUnfinishedToolCallAtFinish(controller, toolCall.raw, {
      toolName: toolCall.outerNameAttr,
    });
  }

  state.toolCall = null;
  deps.markCallEnd();
}

function reconcileRemainingImplicitCallAtFinish(
  controller: StreamController,
  state: QwenStreamMutableState,
  deps: QwenStreamFinishReconcilerDeps
): void {
  const { implicitCall: callState } = state;
  if (!callState) {
    deps.stripLeadingToolCallCloseTagsFromBuffer();
    deps.flushSafeTextPrefix(controller);
    deps.drainStarts(controller);
    return;
  }

  state.implicitCall = null;

  const result = deps.finalizeCallAtFinish(controller, callState, null);
  deps.markCallEnd();
  if (result.truncated) {
    return;
  }
  const shouldFlushTrailingText =
    result.ok || !shouldEmitRawToolCallTextOnError(deps.options);
  if (shouldFlushTrailingText && result.trailingText.length > 0) {
    deps.flushRecoveredTrailingText(controller, callState, result.trailingText);
  }
}

export function reconcileQwenStreamFinish(
  controller: StreamController,
  state: QwenStreamMutableState,
  deps: QwenStreamFinishReconcilerDeps
): void {
  deps.disableScanDeferral();
  if (state.implicitCall) {
    const { done, remainder } = deps.consumeCall(
      controller,
      state.implicitCall,
      "",
      null
    );
    if (done) {
      state.implicitCall = null;
      if (remainder.length > 0) {
        state.buffer = remainder + state.buffer;
      }
      deps.markCallEnd();
      deps.stripLeadingToolCallCloseTagsFromBuffer();
      deps.flushSafeTextPrefix(controller);
      deps.drainStarts(controller);
    }
  }

  // Prose held behind an unterminated `<![CDATA[` is plain text now, so
  // calls in it start here (in reconcileRemainingImplicitCallAtFinish's
  // drainStarts); settle each one, and every call after it, before flushing
  // what is left. Each pass settles a call or shrinks the buffer.
  while (true) {
    const before = state.buffer;
    if (state.toolCall) {
      reconcileOpenToolCallAtFinish(controller, state, deps);
    }
    reconcileRemainingImplicitCallAtFinish(controller, state, deps);
    if (!(state.toolCall || state.implicitCall) && state.buffer === before) {
      break;
    }
  }

  if (state.buffer.length > 0) {
    deps.flushRecoveredBufferText(controller, state.buffer, {
      leading: deps.isTextAtSegmentStart(),
      trailing: true,
    });
    state.buffer = "";
  }

  deps.flushText(controller);
}
