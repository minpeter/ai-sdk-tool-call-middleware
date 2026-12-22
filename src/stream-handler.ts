import type {
  LanguageModelV4,
  LanguageModelV4FunctionTool,
  LanguageModelV4StreamPart,
  LanguageModelV4ToolCall,
  SharedV4Warning,
} from "@ai-sdk/provider";
import type { TCMProtocol } from "./core/protocols/protocol-interface";
import { coerceToolCallPart } from "./core/utils/coercion/tool-call-coercion";
import type { ToolCallValidationMode } from "./core/utils/coercion/tool-call-validator";
import { validateCoercedToolCallPart } from "./core/utils/coercion/tool-call-validator";
import {
  getDebugLevel,
  logParsedChunk,
  logRawChunk,
} from "./core/utils/diagnostics/debug";
import {
  recordForcedToolChoiceDebugSummary,
  recordParsedDebugSummary,
  resetDebugSummary,
} from "./core/utils/diagnostics/debug-summary";
import {
  finishReasonName,
  withEmptyResponseMetadata,
} from "./core/utils/diagnostics/empty-response";
import { extractOnErrorOption } from "./core/utils/diagnostics/on-error";
import { generateToolCallId } from "./core/utils/primitives/id";
import { safeToolCallMetadataText } from "./core/utils/primitives/protocol-utils";
import { createStreamJsonRecoveryTransform } from "./core/utils/recovery/stream-json-recovery";
import {
  normalizeForcedToolChoiceFinishReason,
  normalizeToolCallsFinishReason,
  shouldRewriteFinishReasonToToolCalls,
} from "./core/utils/response/finish-reason";
import {
  createRawTextBlockTracker,
  enqueueReasoningContent,
  enqueueResponseMetadata,
  enqueueValidatedToolCall,
  normalizeUsage,
} from "./core/utils/response/stream-handler-helpers";
import {
  createCitationCaptureTransform,
  createCitationRestoreTransform,
} from "./core/utils/response/text-citations";
import { resolveMiddlewareBypass } from "./core/utils/transport/model-capabilities";
import type {
  ToolCallMiddlewareDebugSummary,
  ToolCallMiddlewareProviderOptions,
} from "./core/utils/transport/provider-options";
import {
  createDroppedProviderToolWarnings,
  decodeOriginalToolsForMiddleware,
  extractToolCallParserOptions,
  getToolCallValidationMode,
  getToolChoiceExpectedToolName,
  isToolChoiceActive,
  isToolChoiceNone,
} from "./core/utils/transport/provider-options";
import {
  findToolChoiceResultText,
  resolveToolChoiceSelection,
} from "./core/utils/transport/tool-choice";

export async function wrapStream({
  protocol,
  doStream,
  doGenerate,
  params,
}: {
  protocol: TCMProtocol;
  doStream: () => ReturnType<LanguageModelV4["doStream"]>;
  doGenerate: () => ReturnType<LanguageModelV4["doGenerate"]>;
  params: {
    providerOptions?: ToolCallMiddlewareProviderOptions;
  };
}) {
  if (
    resolveMiddlewareBypass({ providerOptions: params.providerOptions }) ||
    isToolChoiceNone(params)
  ) {
    // Bypassed or toolChoice 'none': tool calls are not parsed from text, so
    // reset any reused debugSummary and pass through.
    resetDebugSummary(params.providerOptions?.toolCallMiddleware?.debugSummary);
    return doStream();
  }

  const onErrorOptions = extractOnErrorOption(params.providerOptions);
  const tools = decodeOriginalToolsForMiddleware(
    params.providerOptions,
    onErrorOptions
  );

  const extraWarnings = createDroppedProviderToolWarnings(
    params.providerOptions
  );

  const validationMode = getToolCallValidationMode(params.providerOptions);

  if (isToolChoiceActive(params)) {
    return toolChoiceStream({
      doGenerate,
      tools,
      expectedToolName: getToolChoiceExpectedToolName(params.providerOptions),
      options: onErrorOptions,
      extraWarnings,
      debugSummary: params.providerOptions?.toolCallMiddleware?.debugSummary,
      validateToolCalls: validationMode,
      onValidationError: onErrorOptions?.onError,
    });
  }

  const { stream, ...rest } = await doStream();
  const debugLevel = getDebugLevel();
  const collectSummary = Boolean(
    params.providerOptions?.toolCallMiddleware?.debugSummary ||
      debugLevel === "parse"
  );
  const rawTextTracker = createRawTextBlockTracker();
  const options = extractToolCallParserOptions(params.providerOptions);

  const tappedStream =
    debugLevel === "stream" || collectSummary
      ? stream.pipeThrough(
          new TransformStream<
            LanguageModelV4StreamPart,
            LanguageModelV4StreamPart
          >({
            transform(part, controller) {
              if (debugLevel === "stream") {
                logRawChunk(part);
              }
              if (collectSummary) {
                rawTextTracker.record(part);
              }
              controller.enqueue(part);
            },
          })
        )
      : stream;

  // Raw model output, before the protocol parser can drop anything: only a
  // response with none of it counts as empty (see empty-response.ts).
  let seenRawOutput = false;
  let seenReasoning = false;
  const rawOutputTap = new TransformStream<
    LanguageModelV4StreamPart,
    LanguageModelV4StreamPart
  >({
    transform(part, controller) {
      if (
        (part.type === "text-delta" && part.delta.trim() !== "") ||
        part.type === "tool-call" ||
        part.type === "tool-result" ||
        part.type === "file"
      ) {
        seenRawOutput = true;
      } else if (part.type === "reasoning-delta" && part.delta.trim() !== "") {
        seenReasoning = true;
      }
      controller.enqueue(part);
    },
  });

  // Citations ride on the provider's `text-end`, which the protocol parser
  // drops, so they are captured before parsing and restored after it.
  const parsedStream = tappedStream
    .pipeThrough(rawOutputTap)
    .pipeThrough(createCitationCaptureTransform())
    .pipeThrough(protocol.createStreamParser({ tools, options }));
  const recoveredStream = protocol.handlesStreamFallbackRecovery
    ? parsedStream
    : parsedStream.pipeThrough(
        createStreamJsonRecoveryTransform({
          allowsRecovery: (text) =>
            protocol.allowsFallbackRecovery?.(text) ?? true,
          tools,
        })
      );
  const coreStream = recoveredStream.pipeThrough(
    createCitationRestoreTransform()
  );

  let seenToolCall = false;
  let emittedExtraWarnings = extraWarnings.length === 0;
  let emittedSyntheticStreamStart = false;
  let recordedSummary = false;
  const collectedToolCalls: LanguageModelV4ToolCall[] = [];

  const finalizeSummary = () => {
    if (!collectSummary || recordedSummary) {
      return;
    }
    recordedSummary = true;
    recordParsedDebugSummary({
      allText: rawTextTracker.joinBlocks(),
      debugSummary: params.providerOptions?.toolCallMiddleware?.debugSummary,
      extractToolCallSegments: (segmentParams) =>
        protocol.extractToolCallSegments?.(segmentParams) ?? [],
      onError: onErrorOptions?.onError,
      toolCalls: collectedToolCalls,
      tools,
    });
  };

  // Stream warnings can only ride on stream-start, so an empty response is
  // reported through the finish part's providerMetadata.
  const flagEmptyStreamFinish = (
    part: Extract<LanguageModelV4StreamPart, { type: "finish" }>
  ) => {
    if (tools.length === 0 || seenToolCall || seenRawOutput) {
      return part;
    }
    const empty = {
      finishReason: finishReasonName(part.finishReason),
      reasoning: seenReasoning,
    };
    return {
      ...part,
      providerMetadata: withEmptyResponseMetadata(part.providerMetadata, empty),
    };
  };

  const normalizePart = (
    part: LanguageModelV4StreamPart
  ): LanguageModelV4StreamPart | undefined => {
    // Provider-executed tool calls pass through byte-identical and do not
    // trigger the tool-calls finish rewrite: the provider already ran them.
    if (part.type === "tool-call") {
      const coerced = part.providerExecuted
        ? part
        : coerceToolCallPart(part, tools);
      const normalized = validateCoercedToolCallPart(coerced, tools, {
        mode: validationMode,
        onError: onErrorOptions?.onError,
      });
      if (!normalized) {
        return undefined;
      }
      if (collectSummary) {
        collectedToolCalls.push(normalized);
      }
      if (!normalized.providerExecuted) {
        seenToolCall = true;
      }
      return normalized;
    }

    if (part.type !== "finish") {
      return part;
    }

    finalizeSummary();
    const finish = flagEmptyStreamFinish(part);
    if (
      seenToolCall &&
      shouldRewriteFinishReasonToToolCalls(finish.finishReason)
    ) {
      return {
        ...finish,
        finishReason: normalizeToolCallsFinishReason(finish.finishReason),
      };
    }
    return finish;
  };

  const pendingToolInputs = new Map<string, LanguageModelV4StreamPart[]>();
  const shouldBufferToolInputs = validationMode === "reject";

  const enqueueOutputPart = (
    controller: TransformStreamDefaultController<LanguageModelV4StreamPart>,
    part: LanguageModelV4StreamPart
  ) => {
    if (debugLevel === "stream") {
      logParsedChunk(part);
    }
    controller.enqueue(part);
  };

  const handleStreamStartPart = (
    part: Extract<LanguageModelV4StreamPart, { type: "stream-start" }>,
    controller: TransformStreamDefaultController<LanguageModelV4StreamPart>
  ): boolean => {
    if (!emittedExtraWarnings && extraWarnings.length > 0) {
      emittedExtraWarnings = true;
      controller.enqueue({
        ...part,
        warnings: [...(part.warnings ?? []), ...extraWarnings],
      });
      return true;
    }
    return emittedSyntheticStreamStart && (part.warnings?.length ?? 0) === 0;
  };

  const bufferToolInputPart = (part: LanguageModelV4StreamPart): boolean => {
    if (
      !shouldBufferToolInputs ||
      (part.type !== "tool-input-start" &&
        part.type !== "tool-input-delta" &&
        part.type !== "tool-input-end")
    ) {
      return false;
    }
    const buffered = pendingToolInputs.get(part.id);
    if (buffered) {
      buffered.push(part);
    } else {
      pendingToolInputs.set(part.id, [part]);
    }
    return true;
  };

  const emitNormalizedToolCall = (
    part: Extract<LanguageModelV4StreamPart, { type: "tool-call" }>,
    controller: TransformStreamDefaultController<LanguageModelV4StreamPart>
  ): void => {
    const buffered = shouldBufferToolInputs
      ? pendingToolInputs.get(part.toolCallId)
      : undefined;
    if (shouldBufferToolInputs) {
      pendingToolInputs.delete(part.toolCallId);
    }
    const normalizedPart = normalizePart(part);
    if (!normalizedPart) {
      return;
    }
    for (const bufferedPart of buffered ?? []) {
      enqueueOutputPart(controller, bufferedPart);
    }
    enqueueOutputPart(controller, normalizedPart);
  };

  const outputStream = coreStream.pipeThrough(
    new TransformStream<LanguageModelV4StreamPart, LanguageModelV4StreamPart>({
      transform(part, controller) {
        if (
          part.type === "stream-start" &&
          handleStreamStartPart(part, controller)
        ) {
          return;
        }
        if (!emittedExtraWarnings) {
          emittedExtraWarnings = true;
          emittedSyntheticStreamStart = true;
          controller.enqueue({
            type: "stream-start",
            warnings: extraWarnings,
          });
        }
        if (bufferToolInputPart(part)) {
          return;
        }
        if (part.type === "tool-call") {
          emitNormalizedToolCall(part, controller);
          return;
        }
        const normalizedPart = normalizePart(part);
        if (normalizedPart) {
          enqueueOutputPart(controller, normalizedPart);
        }
      },
      flush(controller) {
        pendingToolInputs.clear();
        if (!emittedExtraWarnings && extraWarnings.length > 0) {
          emittedExtraWarnings = true;
          emittedSyntheticStreamStart = true;
          controller.enqueue({
            type: "stream-start",
            warnings: extraWarnings,
          });
        }
        finalizeSummary();
      },
    })
  );

  return {
    ...rest,
    stream: outputStream,
  };
}

export async function toolChoiceStream({
  doGenerate,
  tools,
  expectedToolName,
  options,
  extraWarnings = [],
  debugSummary,
  validateToolCalls = "off",
  onValidationError,
}: {
  doGenerate: () => ReturnType<LanguageModelV4["doGenerate"]>;
  expectedToolName?: string;
  tools?: LanguageModelV4FunctionTool[];
  options?: {
    onError?: (message: string, metadata?: Record<string, unknown>) => void;
  };
  extraWarnings?: SharedV4Warning[];
  debugSummary?: ToolCallMiddlewareDebugSummary;
  validateToolCalls?: ToolCallValidationMode;
  onValidationError?: (
    message: string,
    metadata?: Record<string, unknown>
  ) => void;
}) {
  const normalizedTools = Array.isArray(tools) ? tools : [];
  const result = await doGenerate();
  const firstText = findToolChoiceResultText(result);
  if (typeof firstText === "string" && getDebugLevel() === "parse") {
    logRawChunk(safeToolCallMetadataText(firstText) ?? "");
  }

  const { toolName, input, originText } = resolveToolChoiceSelection({
    text: firstText,
    tools: normalizedTools,
    onError: options?.onError,
    errorMessage: "Failed to parse toolChoice JSON from streamed model output",
    expectedToolName,
  });

  const toolCallId = generateToolCallId();
  const toolCall: LanguageModelV4ToolCall = {
    type: "tool-call",
    toolCallId,
    toolName,
    input,
  };
  const validatedToolCall = validateCoercedToolCallPart(
    toolCall,
    normalizedTools,
    {
      mode: validateToolCalls,
      onError: onValidationError ?? options?.onError,
    }
  );
  if (validatedToolCall) {
    recordForcedToolChoiceDebugSummary({
      debugSummary,
      originText,
      toolCall: validatedToolCall,
    });
  }

  const stream = new ReadableStream<LanguageModelV4StreamPart>({
    start(controller) {
      controller.enqueue({
        type: "stream-start",
        warnings: [...(result?.warnings ?? []), ...extraWarnings],
      });
      enqueueResponseMetadata(controller, result?.response);
      enqueueReasoningContent(controller, result?.content);
      enqueueValidatedToolCall(controller, validatedToolCall);
      controller.enqueue({
        type: "finish",
        usage: normalizeUsage(result?.usage),
        finishReason: validatedToolCall
          ? normalizeForcedToolChoiceFinishReason(result?.finishReason)
          : (result?.finishReason ?? { unified: "stop", raw: "stop" }),
        ...(result?.providerMetadata
          ? { providerMetadata: result.providerMetadata }
          : {}),
      });
      controller.close();
    },
  });

  return {
    request: result?.request || {},
    response: result?.response || {},
    stream,
  };
}
