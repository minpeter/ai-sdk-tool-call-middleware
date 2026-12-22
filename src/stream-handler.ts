import type {
  LanguageModelV4,
  LanguageModelV4Content,
  LanguageModelV4FunctionTool,
  LanguageModelV4StreamPart,
  LanguageModelV4ToolCall,
  LanguageModelV4Usage,
  SharedV4Warning,
} from "@ai-sdk/provider";
import type { TCMProtocol } from "./core/protocols/protocol-interface";
import { coerceToolCallPart } from "./core/utils/coercion/tool-call-coercion";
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

function createRawTextBlockTracker() {
  const blocks: string[][] = [];
  const openBlocksById = new Map<string, string[]>();
  let anonymousBlock: string[] | null = null;

  const getOrCreateBlock = (id: string | null): string[] => {
    if (id !== null) {
      const existing = openBlocksById.get(id);
      if (existing) {
        return existing;
      }
      const created: string[] = [];
      blocks.push(created);
      openBlocksById.set(id, created);
      return created;
    }
    if (!anonymousBlock) {
      anonymousBlock = [];
      blocks.push(anonymousBlock);
    }
    return anonymousBlock;
  };

  return {
    record(part: LanguageModelV4StreamPart): void {
      if (part.type === "text-start") {
        const block: string[] = [];
        blocks.push(block);
        if (typeof part.id === "string" && part.id.length > 0) {
          openBlocksById.set(part.id, block);
        } else {
          anonymousBlock = block;
        }
        return;
      }
      if (part.type === "text-delta") {
        const id =
          typeof part.id === "string" && part.id.length > 0 ? part.id : null;
        getOrCreateBlock(id).push(part.delta);
        return;
      }
      if (part.type === "text-end") {
        if (typeof part.id === "string" && part.id.length > 0) {
          openBlocksById.delete(part.id);
        } else {
          anonymousBlock = null;
        }
      }
    },
    joinBlocks(): string {
      return blocks.map((chunks) => chunks.join("")).join("\n\n");
    },
  };
}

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

  if (isToolChoiceActive(params)) {
    return toolChoiceStream({
      doGenerate,
      tools,
      expectedToolName: getToolChoiceExpectedToolName(params.providerOptions),
      options: onErrorOptions,
      extraWarnings,
      debugSummary: params.providerOptions?.toolCallMiddleware?.debugSummary,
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

  const validationMode = getToolCallValidationMode(params.providerOptions);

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

  const outputStream = coreStream.pipeThrough(
    new TransformStream<LanguageModelV4StreamPart, LanguageModelV4StreamPart>({
      transform(part, controller) {
        if (part.type === "stream-start") {
          if (!emittedExtraWarnings && extraWarnings.length > 0) {
            emittedExtraWarnings = true;
            controller.enqueue({
              ...part,
              warnings: [...(part.warnings ?? []), ...extraWarnings],
            });
            return;
          }
          if (
            emittedSyntheticStreamStart &&
            (part.warnings?.length ?? 0) === 0
          ) {
            return;
          }
        }

        if (!emittedExtraWarnings) {
          emittedExtraWarnings = true;
          emittedSyntheticStreamStart = true;
          controller.enqueue({
            type: "stream-start",
            warnings: extraWarnings,
          });
        }

        const normalizedPart = normalizePart(part);
        if (!normalizedPart) {
          return;
        }
        if (debugLevel === "stream") {
          logParsedChunk(normalizedPart);
        }
        controller.enqueue(normalizedPart);
      },
      flush(controller) {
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

function enqueueReasoningContent(
  controller: ReadableStreamDefaultController<LanguageModelV4StreamPart>,
  content: LanguageModelV4Content[] | undefined
) {
  for (const part of content ?? []) {
    if (part.type !== "reasoning") {
      continue;
    }
    const id = generateToolCallId();
    controller.enqueue({
      type: "reasoning-start",
      id,
      ...(part.providerMetadata
        ? { providerMetadata: part.providerMetadata }
        : {}),
    });
    if (part.text.length > 0) {
      controller.enqueue({ type: "reasoning-delta", id, delta: part.text });
    }
    controller.enqueue({ type: "reasoning-end", id });
  }
}

export async function toolChoiceStream({
  doGenerate,
  tools,
  expectedToolName,
  options,
  extraWarnings = [],
  debugSummary,
}: {
  doGenerate: () => ReturnType<LanguageModelV4["doGenerate"]>;
  expectedToolName?: string;
  tools?: LanguageModelV4FunctionTool[];
  options?: {
    onError?: (message: string, metadata?: Record<string, unknown>) => void;
  };
  extraWarnings?: SharedV4Warning[];
  debugSummary?: ToolCallMiddlewareDebugSummary;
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
  recordForcedToolChoiceDebugSummary({
    debugSummary,
    originText,
    toolCall,
  });

  const stream = new ReadableStream<LanguageModelV4StreamPart>({
    start(controller) {
      controller.enqueue({
        type: "stream-start",
        warnings: [...(result?.warnings ?? []), ...extraWarnings],
      });
      const { id, timestamp, modelId } = result?.response ?? {};
      if (
        id !== undefined ||
        timestamp !== undefined ||
        modelId !== undefined
      ) {
        controller.enqueue({
          type: "response-metadata",
          ...(id === undefined ? {} : { id }),
          ...(timestamp === undefined ? {} : { timestamp }),
          ...(modelId === undefined ? {} : { modelId }),
        });
      }
      enqueueReasoningContent(controller, result?.content);
      controller.enqueue({
        type: "tool-input-start",
        id: toolCallId,
        toolName,
      });
      if (input.length > 0) {
        controller.enqueue({
          type: "tool-input-delta",
          id: toolCallId,
          delta: input,
        });
      }
      controller.enqueue({
        type: "tool-input-end",
        id: toolCallId,
      });
      controller.enqueue(toolCall);
      controller.enqueue({
        type: "finish",
        usage: normalizeUsage(result?.usage),
        finishReason: normalizeForcedToolChoiceFinishReason(
          result?.finishReason
        ),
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

const ZERO_USAGE: LanguageModelV4Usage = {
  inputTokens: {
    total: 0,
    noCache: undefined,
    cacheRead: undefined,
    cacheWrite: undefined,
  },
  outputTokens: {
    total: 0,
    text: undefined,
    reasoning: undefined,
  },
};

function normalizeUsage(usage: unknown): LanguageModelV4Usage {
  if (!usage || typeof usage !== "object") {
    return ZERO_USAGE;
  }

  const usageRecord = usage as Record<string, unknown>;
  const input = usageRecord.inputTokens;
  const output = usageRecord.outputTokens;
  if (
    input &&
    typeof input === "object" &&
    output &&
    typeof output === "object"
  ) {
    return usage as LanguageModelV4Usage;
  }

  if (typeof input === "number" && typeof output === "number") {
    return {
      inputTokens: {
        total: input,
        noCache: undefined,
        cacheRead: undefined,
        cacheWrite: undefined,
      },
      outputTokens: {
        total: output,
        text: undefined,
        reasoning: undefined,
      },
    };
  }

  return ZERO_USAGE;
}
