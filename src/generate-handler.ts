import type {
  LanguageModelV4,
  LanguageModelV4Content,
  LanguageModelV4FunctionTool,
  LanguageModelV4ToolCall,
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
import type { EmptyResponse } from "./core/utils/diagnostics/empty-response";
import {
  emptyResponseWarning,
  findEmptyResponse,
  finishReasonName,
  withEmptyResponseMetadata,
} from "./core/utils/diagnostics/empty-response";
import { extractOnErrorOption } from "./core/utils/diagnostics/on-error";
import { generateToolCallId } from "./core/utils/primitives/id";
import { safeToolCallMetadataText } from "./core/utils/primitives/protocol-utils";
import { recoverToolCallFromJsonCandidatesWithStatus } from "./core/utils/recovery/generated-text-json-recovery";
import {
  normalizeForcedToolChoiceFinishReason,
  normalizeToolCallsFinishReason,
  shouldRewriteFinishReasonToToolCalls,
} from "./core/utils/response/finish-reason";
import { carryTextPartAnnotations } from "./core/utils/response/text-citations";
import { resolveMiddlewareBypass } from "./core/utils/transport/model-capabilities";
import type { ToolCallMiddlewareProviderOptions } from "./core/utils/transport/provider-options";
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

function appendDroppedProviderToolWarnings(
  warnings: SharedV4Warning[] | undefined,
  providerOptions: unknown
): SharedV4Warning[] {
  const droppedWarnings = createDroppedProviderToolWarnings(providerOptions);
  if (droppedWarnings.length === 0) {
    return warnings ?? [];
  }
  return [...(warnings ?? []), ...droppedWarnings];
}

/** Flags a tool-enabled response that carries neither text nor a tool call. */
function flagEmptyResponse<
  R extends {
    providerMetadata?: Parameters<typeof withEmptyResponseMetadata>[0];
    warnings: SharedV4Warning[];
  },
>(result: R, empty: EmptyResponse | undefined): R {
  if (!empty) {
    return result;
  }
  return {
    ...result,
    warnings: [...result.warnings, emptyResponseWarning(empty)],
    providerMetadata: withEmptyResponseMetadata(result.providerMetadata, empty),
  };
}

async function handleToolChoice(
  doGenerate: () => ReturnType<LanguageModelV4["doGenerate"]>,
  params: { providerOptions?: ToolCallMiddlewareProviderOptions },
  tools: LanguageModelV4FunctionTool[]
) {
  const result = await doGenerate();
  const firstText = findToolChoiceResultText(result);
  const onError = extractOnErrorOption(params.providerOptions)?.onError;

  if (typeof firstText === "string" && getDebugLevel() === "parse") {
    logRawChunk(safeToolCallMetadataText(firstText) ?? "");
  }

  const { toolName, input, originText } = resolveToolChoiceSelection({
    text: firstText,
    tools,
    onError,
    errorMessage: "Failed to parse toolChoice JSON from generated model output",
    expectedToolName: getToolChoiceExpectedToolName(params.providerOptions),
  });

  const toolCall: LanguageModelV4ToolCall = {
    type: "tool-call",
    toolCallId: generateToolCallId(),
    toolName,
    input,
  };

  const validatedToolCall = validateCoercedToolCallPart(toolCall, tools, {
    mode: getToolCallValidationMode(params.providerOptions),
    onError,
  });

  if (validatedToolCall) {
    recordForcedToolChoiceDebugSummary({
      debugSummary: params.providerOptions?.toolCallMiddleware?.debugSummary,
      originText,
      toolCall: validatedToolCall,
    });
  }

  // Text content is consumed by the forced tool call; every other part
  // (reasoning, files, sources) is model output the caller may still need.
  const nonTextContent = (result.content ?? []).filter(
    (part) => part.type !== "text"
  );

  // `structuredOutputText` points at the text that just became the tool call;
  // leaving it would let the SDK parse the tool input as structured output.
  const { structuredOutputText: _consumedText, ...resultWithoutText } = result;

  return {
    ...resultWithoutText,
    content: validatedToolCall
      ? [...nonTextContent, validatedToolCall]
      : nonTextContent,
    warnings: appendDroppedProviderToolWarnings(
      result.warnings,
      params.providerOptions
    ),
    finishReason: validatedToolCall
      ? normalizeForcedToolChoiceFinishReason(result.finishReason)
      : result.finishReason,
  };
}

function parseContent(
  content: LanguageModelV4Content[],
  protocol: TCMProtocol,
  tools: LanguageModelV4FunctionTool[],
  providerOptions?: ToolCallMiddlewareProviderOptions
): LanguageModelV4Content[] {
  const parsed: LanguageModelV4Content[] = [];
  const validationMode = getToolCallValidationMode(providerOptions);
  const onError = extractOnErrorOption(providerOptions)?.onError;

  const finalizePart = (part: LanguageModelV4Content): void => {
    if (part.type === "tool-call" && !part.providerExecuted) {
      const coerced = coerceToolCallPart(part, tools);
      const validated = validateCoercedToolCallPart(coerced, tools, {
        mode: validationMode,
        onError,
      });
      if (validated) {
        parsed.push(validated);
      }
      return;
    }
    parsed.push(part);
  };

  for (const contentItem of content) {
    if (contentItem.type === "text") {
      const textParts = parseTextContent({
        contentItem,
        protocol,
        providerOptions,
        tools,
      });
      for (const part of carryTextPartAnnotations(contentItem, textParts)) {
        finalizePart(part);
      }
      continue;
    }

    finalizePart(contentItem);
  }

  return parsed;
}

function parseTextContent(options: {
  contentItem: Extract<LanguageModelV4Content, { type: "text" }>;
  protocol: TCMProtocol;
  providerOptions?: ToolCallMiddlewareProviderOptions;
  tools: LanguageModelV4FunctionTool[];
}): LanguageModelV4Content[] {
  const { contentItem, protocol, providerOptions, tools } = options;
  const debugLevel = getDebugLevel();
  const { text } = contentItem;
  if (debugLevel === "stream") {
    logRawChunk(safeToolCallMetadataText(text) ?? "");
  }
  const parserOptions = extractToolCallParserOptions(providerOptions);

  const parsedByProtocol = protocol.parseGeneratedText({
    text,
    tools,
    options: parserOptions,
  });

  if (parsedByProtocol.some((part) => part.type === "tool-call")) {
    return parsedByProtocol;
  }

  if (
    (typeof text === "string" &&
      protocol.isDefinitelyPlainGeneratedText?.(text) === true) ||
    protocol.allowsFallbackRecovery?.(text) === false
  ) {
    return parsedByProtocol;
  }

  const recoveredFromJson = recoverToolCallFromJsonCandidatesWithStatus(
    text,
    tools
  );
  return recoveredFromJson.kind === "none"
    ? parsedByProtocol
    : recoveredFromJson.content;
}

function logParsedContent(content: LanguageModelV4Content[]) {
  if (getDebugLevel() === "stream") {
    for (const part of content) {
      logParsedChunk(part);
    }
  }
}

export async function wrapGenerate({
  protocol,
  doGenerate,
  params,
}: {
  protocol: TCMProtocol;
  doGenerate: () => ReturnType<LanguageModelV4["doGenerate"]>;
  params: {
    providerOptions?: ToolCallMiddlewareProviderOptions;
  };
}) {
  if (
    resolveMiddlewareBypass({ providerOptions: params.providerOptions }) ||
    isToolChoiceNone(params)
  ) {
    // Bypassed or toolChoice 'none': no tool prompt was injected and tool calls
    // are not parsed from text, so reset any reused debugSummary and pass through.
    resetDebugSummary(params.providerOptions?.toolCallMiddleware?.debugSummary);
    return doGenerate();
  }

  const onError = extractOnErrorOption(params.providerOptions);
  const tools = decodeOriginalToolsForMiddleware(
    params.providerOptions,
    onError
  );

  if (isToolChoiceActive(params)) {
    return handleToolChoice(doGenerate, params, tools);
  }

  const result = await doGenerate();

  if (result.content.length === 0) {
    recordParsedDebugSummary({
      allText: "",
      debugSummary: params.providerOptions?.toolCallMiddleware?.debugSummary,
      extractToolCallSegments: (segmentParams) =>
        protocol.extractToolCallSegments?.(segmentParams) ?? [],
      onError: onError?.onError,
      toolCalls: [],
      tools,
    });
    return flagEmptyResponse(
      {
        ...result,
        warnings: appendDroppedProviderToolWarnings(
          result.warnings,
          params.providerOptions
        ),
      },
      tools.length > 0
        ? findEmptyResponse([], finishReasonName(result.finishReason))
        : undefined
    );
  }

  const newContent = parseContent(
    result.content,
    protocol,
    tools,
    params.providerOptions
  );

  logParsedContent(newContent);
  recordParsedDebugSummary({
    allText: result.content
      .filter(
        (c): c is Extract<LanguageModelV4Content, { type: "text" }> =>
          c.type === "text"
      )
      .map((c) => c.text)
      .join("\n\n"),
    debugSummary: params.providerOptions?.toolCallMiddleware?.debugSummary,
    extractToolCallSegments: (segmentParams) =>
      protocol.extractToolCallSegments?.(segmentParams) ?? [],
    onError: onError?.onError,
    toolCalls: newContent.filter(
      (p): p is Extract<LanguageModelV4Content, { type: "tool-call" }> =>
        p.type === "tool-call"
    ),
    tools,
  });

  // Only client-executed tool calls signal that the SDK should run a tool;
  // provider-executed calls already finished on the provider side.
  const hasParsedToolCall = newContent.some(
    (part) => part.type === "tool-call" && !part.providerExecuted
  );

  return flagEmptyResponse(
    {
      ...result,
      content: newContent,
      warnings: appendDroppedProviderToolWarnings(
        result.warnings,
        params.providerOptions
      ),
      finishReason:
        hasParsedToolCall &&
        shouldRewriteFinishReasonToToolCalls(result.finishReason)
          ? normalizeToolCallsFinishReason(result.finishReason)
          : result.finishReason,
    },
    tools.length > 0
      ? findEmptyResponse(result.content, finishReasonName(result.finishReason))
      : undefined
  );
}
