import type { LanguageModelV4StreamPart } from "@ai-sdk/provider";
import type { QwenStreamCallState } from "./stream-call-content";

export type StreamController =
  TransformStreamDefaultController<LanguageModelV4StreamPart>;
export type StreamingCallState = QwenStreamCallState;
export type ToolCallMode = "unknown" | "single" | "multi";

export interface ToolCallContainerState {
  activeCall: StreamingCallState | null;
  emittedToolCallCount: number;
  innerBuffer: string;
  mode: ToolCallMode;
  outerNameAttr: string | null;
  outerOpenTag: string;
  raw: string;
}

export function createStreamingCallState(options: {
  endTagName: string;
  placement?: StreamingCallState["placement"];
  raw: string;
  toolCallId: string;
  toolName: string | null;
}): StreamingCallState {
  return {
    endTagName: options.endTagName,
    toolCallId: options.toolCallId,
    toolName: options.toolName,
    hasEmittedStart: false,
    partialParam: null,
    emittedInput: "",
    pendingToolInputParts: [],
    raw: options.raw,
    args: Object.create(null) as Record<string, unknown>,
    buffer: "",
    ...(options.placement ? { placement: options.placement } : {}),
  };
}
