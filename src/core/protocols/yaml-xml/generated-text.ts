import type {
  LanguageModelV4Content,
  LanguageModelV4FunctionTool,
} from "@ai-sdk/provider";
import { generateToolCallId } from "../../utils/primitives/id";
import {
  addTextSegment,
  extractToolNames,
  safeToolCallMetadataError,
  safeToolCallMetadataText,
} from "../../utils/primitives/protocol-utils";
import { toolCallTextHasPrototypeSensitiveKey } from "../../utils/security/prototype-sensitive-keys";
import { stringifyToolInputWithSchema } from "../../utils/streaming/tool-input-streaming";
import type { ParserOptions } from "../protocol-interface";
import {
  buildSchemaPropNameSet,
  parseYamlContent,
  safeYamlFailureCause,
} from "./parsing";
import type { ToolCallMatch } from "./tag-finding";
import { findToolCalls } from "./tag-finding";

function processToolCallMatch(
  text: string,
  tc: ToolCallMatch,
  currentIndex: number,
  processedElements: LanguageModelV4Content[],
  tools: LanguageModelV4FunctionTool[],
  options?: ParserOptions
): number {
  addTextSegment(text.slice(currentIndex, tc.startIndex), processedElements);

  if (!tc.complete) {
    // Cut off inside a value: no call, the markup stays text.
    const originalText = text.slice(tc.startIndex, tc.endIndex);
    options?.onError?.(
      tc.status === "interrupted"
        ? "Could not complete YAML tool call: another tool call started before its closing tag."
        : "Could not complete YAML tool call: the output ended inside it.",
      {
        toolCall: safeToolCallMetadataText(originalText),
        toolName: tc.toolName,
        toolCallId: generateToolCallId(),
        dropReason: "unfinished-tool-call",
      }
    );
    if (!toolCallTextHasPrototypeSensitiveKey(originalText)) {
      processedElements.push({ type: "text", text: originalText });
    }
    return tc.endIndex;
  }

  const result = parseYamlContent(
    tc.content,
    buildSchemaPropNameSet(tc.toolName, tools)
  );
  if (result.ok) {
    try {
      processedElements.push({
        type: "tool-call",
        toolCallId: generateToolCallId(),
        toolName: tc.toolName,
        input: stringifyToolInputWithSchema({
          toolName: tc.toolName,
          args: result.value,
          tools,
        }),
      });
    } catch (error) {
      const originalText = text.slice(tc.startIndex, tc.endIndex);
      options?.onError?.("Could not parse YAML tool call", {
        toolCall: safeToolCallMetadataText(originalText),
        toolName: tc.toolName,
        toolCallId: generateToolCallId(),
        dropReason: "malformed-tool-call-body",
        error: safeToolCallMetadataError(error, originalText),
      });
      if (!toolCallTextHasPrototypeSensitiveKey(originalText)) {
        processedElements.push({ type: "text", text: originalText });
      }
    }
  } else {
    const originalText = text.slice(tc.startIndex, tc.endIndex);
    options?.onError?.("Could not parse YAML tool call", {
      toolCall: safeToolCallMetadataText(originalText),
      toolName: tc.toolName,
      toolCallId: generateToolCallId(),
      dropReason: "malformed-tool-call-body",
      cause: safeYamlFailureCause(result.failure, originalText),
    });
    if (!toolCallTextHasPrototypeSensitiveKey(originalText)) {
      processedElements.push({ type: "text", text: originalText });
    }
  }

  return tc.endIndex;
}

export function parseYamlXmlGeneratedText({
  text,
  tools,
  options,
}: {
  text: string;
  tools: LanguageModelV4FunctionTool[];
  options?: ParserOptions;
}): LanguageModelV4Content[] {
  const toolNames = extractToolNames(tools);
  if (toolNames.length === 0) {
    return [{ type: "text", text }];
  }

  const processedElements: LanguageModelV4Content[] = [];
  let currentIndex = 0;
  for (const tc of findToolCalls(text, toolNames)) {
    currentIndex = processToolCallMatch(
      text,
      tc,
      currentIndex,
      processedElements,
      tools,
      options
    );
  }

  if (currentIndex < text.length) {
    addTextSegment(text.slice(currentIndex), processedElements);
  }

  return processedElements;
}

export function extractYamlXmlToolCallSegments({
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

  return findToolCalls(text, toolNames)
    .filter((tc) => tc.complete)
    .map((tc) => `<${tc.toolName}>${tc.content}</${tc.toolName}>`);
}
