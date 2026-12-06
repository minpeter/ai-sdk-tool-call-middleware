import type {
  LanguageModelV4Content,
  LanguageModelV4FunctionTool,
} from "@ai-sdk/provider";
import { parse } from "../../../rxml";
import { generateToolCallId } from "../../utils/primitives/id";
import {
  extractToolNames,
  safeToolCallMetadataError,
  safeToolCallMetadataText,
} from "../../utils/primitives/protocol-utils";
import { recoverToolCallFromJsonCandidatesWithStatus } from "../../utils/recovery/generated-text-json-recovery";
import { toolCallTextHasPrototypeSensitiveKey } from "../../utils/security/prototype-sensitive-keys";
import { stringifyToolInputWithSchema } from "../../utils/streaming/tool-input-streaming";
import type { ParserOptions } from "../protocol-interface";
import { plainTextBodyFallback } from "./progress-analysis";
import {
  unclosedToolBodyEnding,
  withoutPartialClosingTag,
} from "./tool-body-ending";
import {
  buildToolStringPropsMap,
  findToolCalls,
  findToolCallsWithFallbacks,
} from "./tool-call-finder";

interface ProcessToolCallParams {
  options?: ParserOptions;
  parseOptions?: Record<string, unknown>;
  processedElements: LanguageModelV4Content[];
  text: string;
  toolCall: {
    toolName: string;
    content: string;
    startIndex: number;
    endIndex: number;
    unclosed?: boolean;
  };
  tools: LanguageModelV4FunctionTool[];
}

/**
 * Whether a call the text ends inside is dropped before parsing (P2): it is
 * kept only when every argument element was closed and only the tool's
 * closing tag is missing. A value cut off at the end never becomes a call;
 * text around the tag reads as prose mentioning the tool ("silent": the
 * rest stays text). The stream applies the same rule at finish.
 */
function dropUnclosedCall(
  toolCall: ProcessToolCallParams["toolCall"],
  toolSchema: unknown
): { dropReason: string; message: string } | "silent" | null {
  if (!toolCall.unclosed) {
    return null;
  }
  const ending = unclosedToolBodyEnding(
    toolCall.content,
    toolCall.toolName,
    toolSchema
  );
  if (ending === "complete") {
    return null;
  }
  return ending === "text"
    ? "silent"
    : {
        dropReason: "unfinished-tool-call",
        message: `Could not complete XML tool call at end of text: ${toolCall.toolName}`,
      };
}

function getToolSchema(tools: LanguageModelV4FunctionTool[], toolName: string) {
  return tools.find((t) => t.name === toolName)?.inputSchema;
}

function allowPlainTextBodyFallback(
  parseOptions?: Record<string, unknown>
): boolean {
  return parseOptions?.repair !== false;
}

function processToolCall(params: ProcessToolCallParams): void {
  const { toolCall, tools, options, text, processedElements, parseOptions } =
    params;
  const toolSchema = getToolSchema(tools, toolCall.toolName);

  const drop = dropUnclosedCall(toolCall, toolSchema);
  if (drop !== null && drop !== "silent") {
    const originalCallText = text.slice(toolCall.startIndex, toolCall.endIndex);
    options?.onError?.(drop.message, {
      toolCall: safeToolCallMetadataText(originalCallText),
      toolName: toolCall.toolName,
      toolCallId: generateToolCallId(),
      dropReason: drop.dropReason,
    });
    if (!toolCallTextHasPrototypeSensitiveKey(originalCallText)) {
      processedElements.push({ type: "text", text: originalCallText });
    }
    return;
  }

  const body = toolCall.unclosed
    ? withoutPartialClosingTag(toolCall.content, toolCall.toolName)
    : toolCall.content;
  const parseConfig = {
    ...(parseOptions ?? {}),
    onError:
      options?.onError ??
      (parseOptions as { onError?: ParserOptions["onError"] } | undefined)
        ?.onError,
  };

  try {
    const parsed =
      (allowPlainTextBodyFallback(parseOptions)
        ? plainTextBodyFallback(body, toolSchema)
        : null) ?? parse(body, toolSchema, parseConfig);
    processedElements.push({
      type: "tool-call",
      toolCallId: generateToolCallId(),
      toolName: toolCall.toolName,
      input: stringifyToolInputWithSchema({
        toolName: toolCall.toolName,
        args: parsed,
        tools,
      }),
    });
  } catch (error) {
    const originalCallText = text.slice(toolCall.startIndex, toolCall.endIndex);
    options?.onError?.(
      `Could not process XML tool call: ${toolCall.toolName}`,
      {
        toolCall: safeToolCallMetadataText(originalCallText),
        error: safeToolCallMetadataError(error, originalCallText),
        toolName: toolCall.toolName,
        toolCallId: generateToolCallId(),
        dropReason: "malformed-tool-call-body",
      }
    );
    if (toolCallTextHasPrototypeSensitiveKey(originalCallText)) {
      return;
    }
    processedElements.push({ type: "text", text: originalCallText });
  }
}

function pushGeneratedTextSegment(
  processedElements: LanguageModelV4Content[],
  text: string,
  tools: LanguageModelV4FunctionTool[]
): void {
  const recovered = recoverToolCallFromJsonCandidatesWithStatus(text, tools);
  if (
    recovered.kind === "recovered" ||
    recovered.kind === "dropped-sensitive-candidate"
  ) {
    processedElements.push(...recovered.content);
    return;
  }
  processedElements.push({ type: "text", text });
}

export function parseMorphXmlGeneratedText({
  text,
  tools,
  options,
  parseOptions,
}: {
  text: string;
  tools: LanguageModelV4FunctionTool[];
  options?: ParserOptions;
  parseOptions: Record<string, unknown>;
}): LanguageModelV4Content[] {
  const toolNames = extractToolNames(tools);
  if (toolNames.length === 0) {
    return [{ type: "text", text }];
  }

  const processedElements: LanguageModelV4Content[] = [];
  let currentIndex = 0;

  const { parseText, toolCalls } = findToolCallsWithFallbacks(text, tools);

  for (const tc of toolCalls) {
    if (
      tc.unclosed &&
      dropUnclosedCall(tc, getToolSchema(tools, tc.toolName)) === "silent"
    ) {
      // Not a call: the rest of the text stays text.
      continue;
    }
    if (tc.startIndex > currentIndex) {
      pushGeneratedTextSegment(
        processedElements,
        parseText.slice(currentIndex, tc.startIndex),
        tools
      );
    }
    processToolCall({
      toolCall: tc,
      tools,
      options,
      text: parseText,
      processedElements,
      parseOptions,
    });
    currentIndex = tc.endIndex;
  }

  if (currentIndex < parseText.length) {
    pushGeneratedTextSegment(
      processedElements,
      parseText.slice(currentIndex),
      tools
    );
  }

  return processedElements;
}

export function extractMorphXmlToolCallSegments({
  text,
  tools,
}: {
  text: string;
  tools: LanguageModelV4FunctionTool[];
}): string[] {
  const toolNames = tools.map((t) => t.name).filter(Boolean) as string[];
  if (toolNames.length === 0) {
    return [];
  }

  // A call the text ends inside is kept by the parser only when nothing but
  // its closing tag is missing; only those count as call segments.
  return findToolCalls(text, toolNames, buildToolStringPropsMap(tools))
    .filter(
      (tc) =>
        !tc.unclosed ||
        unclosedToolBodyEnding(
          tc.content,
          tc.toolName,
          getToolSchema(tools, tc.toolName)
        ) === "complete"
    )
    .map((tc) => tc.segment);
}
