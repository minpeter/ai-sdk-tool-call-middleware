import type {
  LanguageModelV4FunctionTool,
  LanguageModelV4StreamPart,
} from "@ai-sdk/provider";
import { generateToolCallId } from "../../utils/primitives/id";
import {
  safeToolCallMetadataError,
  safeToolCallMetadataText,
} from "../../utils/primitives/protocol-utils";
import { toolCallTextHasPrototypeSensitiveKey } from "../../utils/security/prototype-sensitive-keys";
import {
  emitToolInputProgressDelta,
  enqueueToolInputEnd,
  shouldEmitRawToolCallTextOnError,
} from "../../utils/streaming/tool-input-streaming";
import type { ParserOptions } from "../protocol-interface";
import type { ResolvedGlm5ProtocolOptions } from "./call-parsing";
import { parseGlm5CallBody, stringifyGlm5CallInput } from "./call-parsing";
import { clearGlm5StreamBody, materializeGlm5StreamBody } from "./stream-body";
import type { ActiveGlm5Call } from "./stream-close-scanner";
import {
  createGlm5CloseTagScanner,
  hasPotentialGlm5StructuralTagSuffix,
  materializeRawGlm5Call,
} from "./stream-close-scanner";
import { createGlm5CallFinalizer } from "./stream-finalization";

type StreamController =
  TransformStreamDefaultController<LanguageModelV4StreamPart>;

interface Glm5StreamLifecycleOptions {
  bodyLengthLimit: number;
  flushText: (controller: StreamController, text?: string) => void;
  onStreamPoisoned: () => void;
  options?: ParserOptions;
  protocolOptions: ResolvedGlm5ProtocolOptions;
  tools: LanguageModelV4FunctionTool[];
}

export interface Glm5StreamLifecycle {
  closeToolInput: (controller: StreamController, call: ActiveGlm5Call) => void;
  emitRawFallback: (controller: StreamController, raw: string) => void;
  finalizeCall: (
    controller: StreamController,
    call: ActiveGlm5Call,
    closeTag: string,
    incomplete: boolean
  ) => void;
  markCallFailed: (
    controller: StreamController,
    call: ActiveGlm5Call,
    raw: string,
    error?: unknown,
    dropReason?: string
  ) => void;
  markCallOversized: (
    controller: StreamController,
    call: ActiveGlm5Call
  ) => void;
  updateToolInputProgress: (
    controller: StreamController,
    call: ActiveGlm5Call
  ) => void;
}

const OVERSIZED_GLM5_TOOL_CALL_METADATA =
  "[oversized GLM-5.2 tool call omitted]";

export function createGlm5StreamLifecycle({
  bodyLengthLimit,
  flushText,
  onStreamPoisoned,
  options,
  protocolOptions,
  tools,
}: Glm5StreamLifecycleOptions): Glm5StreamLifecycle {
  const emitRawFallback = (controller: StreamController, raw: string) => {
    if (
      shouldEmitRawToolCallTextOnError(options) &&
      !toolCallTextHasPrototypeSensitiveKey(raw)
    ) {
      flushText(controller, raw);
    }
  };

  const reportFailure = (
    raw: string,
    call: ActiveGlm5Call,
    error?: unknown,
    dropReason = "malformed-glm5-tool-call"
  ) => {
    options?.onError?.("Could not parse streaming GLM-5.2 tool call.", {
      dropReason,
      ...(error === undefined
        ? {}
        : { error: safeToolCallMetadataError(error, raw) }),
      toolCall: safeToolCallMetadataText(raw),
      toolCallId: call.id ?? undefined,
      toolName: call.toolName ?? undefined,
    });
  };

  const ensureToolInputStarted = (
    controller: StreamController,
    call: ActiveGlm5Call,
    toolName: string
  ) => {
    if (call.id || call.failed) {
      return;
    }
    flushText(controller);
    call.id = generateToolCallId();
    call.toolName = toolName;
    controller.enqueue({
      type: "tool-input-start",
      id: call.id,
      toolName,
    });
  };

  const closeToolInput = (
    controller: StreamController,
    call: ActiveGlm5Call
  ) => {
    if (!(call.id && !call.inputEnded)) {
      return;
    }
    enqueueToolInputEnd({ controller, id: call.id });
    call.inputEnded = true;
  };

  const markCallFailed = (
    controller: StreamController,
    call: ActiveGlm5Call,
    raw: string,
    error?: unknown,
    dropReason?: string
  ) => {
    if (!call.failed) {
      reportFailure(raw, call, error, dropReason);
      call.failed = true;
    }
    closeToolInput(controller, call);
  };

  const markCallOversized = (
    controller: StreamController,
    call: ActiveGlm5Call
  ) => {
    if (!call.failed) {
      options?.onError?.("Could not parse streaming GLM-5.2 tool call.", {
        bodyLengthLimit,
        dropReason: "malformed-glm5-tool-call",
        toolCall: OVERSIZED_GLM5_TOOL_CALL_METADATA,
        toolCallId: call.id ?? undefined,
        toolName: call.toolName ?? undefined,
      });
      call.failed = true;
    }
    closeToolInput(controller, call);

    // An oversized argument can contain arbitrary literal close markers. Once
    // the hard limit is crossed there is no safe structural boundary at which
    // to resume, so poison the remainder of this model stream. Drop all large
    // retained strings immediately and never reconstruct a raw fallback.
    clearGlm5StreamBody(call.body);
    call.closeScanner = createGlm5CloseTagScanner();
    call.emittedInput = "";
    call.openTag = "";
    call.oversized = true;
    call.suppressRemainderResync = true;
    onStreamPoisoned();
  };

  const updateToolInputProgress = (
    controller: StreamController,
    call: ActiveGlm5Call
  ) => {
    if (
      call.failed ||
      call.markdownCodePrefixed ||
      call.closeScanner.firstClose ||
      call.body.length < call.nextProgressParseLength
    ) {
      return;
    }
    call.nextProgressParseLength =
      call.body.length === 0 ? 1 : call.body.length * 2;
    const materializedBody = materializeGlm5StreamBody(call.body);
    if (hasPotentialGlm5StructuralTagSuffix(materializedBody)) {
      return;
    }

    let snapshot: ReturnType<typeof parseGlm5CallBody>;
    try {
      snapshot = parseGlm5CallBody({
        body: materializedBody,
        complete: false,
        protocolOptions,
        tools,
      });
    } catch (error) {
      markCallFailed(controller, call, materializeRawGlm5Call(call), error);
      return;
    }
    if (!snapshot) {
      return;
    }
    ensureToolInputStarted(controller, call, snapshot.toolName);
    if (!(call.id && call.toolName === snapshot.toolName)) {
      return;
    }
    try {
      const fullInput = stringifyGlm5CallInput(snapshot, tools);
      emitToolInputProgressDelta({
        controller,
        fullInput,
        id: call.id,
        state: call,
      });
    } catch (error) {
      markCallFailed(controller, call, materializeRawGlm5Call(call), error);
    }
  };

  const finalizeCall = createGlm5CallFinalizer({
    closeToolInput,
    emitRawFallback,
    ensureToolInputStarted,
    flushText,
    markCallFailed,
    options,
    protocolOptions,
    tools,
  });

  return {
    closeToolInput,
    emitRawFallback,
    finalizeCall,
    markCallFailed,
    markCallOversized,
    updateToolInputProgress,
  };
}
