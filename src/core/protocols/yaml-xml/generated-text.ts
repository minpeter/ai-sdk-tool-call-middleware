import type {
  LanguageModelV4Content,
  LanguageModelV4FunctionTool,
} from "@ai-sdk/provider";
import { generateToolCallId } from "../../utils/primitives/id";
import {
  extractToolNames,
  safeToolCallMetadataError,
  safeToolCallMetadataText,
} from "../../utils/primitives/protocol-utils";
import { toolCallTextHasPrototypeSensitiveKey } from "../../utils/security/prototype-sensitive-keys";
import { stringifyToolInputWithSchema } from "../../utils/streaming/tool-input-streaming";
import { tryRepairXmlSelfClosingRootWithBody } from "../../utils/xml/xml-root-repair";
import type { ParserOptions } from "../protocol-interface";
import {
  addTextOrForeignToolCalls,
  FOREIGN_TOOL_CALL_CLOSE_RE,
  findForeignBlockHoldStart,
  recoverGatedForeignCalls,
} from "./foreign-recovery";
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
  if (tc.startIndex < currentIndex) {
    return currentIndex;
  }

  addTextOrForeignToolCalls(
    text.slice(currentIndex, tc.startIndex),
    processedElements,
    tools
  );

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

/**
 * A tool tag inside a foreign `<tool_call>{…}` JSON block that opened before
 * it (`"content": "literal <write_file> text"`): like the stream parser, try
 * the block first. Returns where the consumed block ends, or null when the
 * tool tag is parsed as a yaml-xml call.
 */
function consumeForeignBlockAroundTag(
  text: string,
  currentIndex: number,
  tc: ToolCallMatch,
  processedElements: LanguageModelV4Content[],
  tools: LanguageModelV4FunctionTool[]
): number | null {
  let from = currentIndex;
  while (from < tc.startIndex) {
    const rest = text.slice(from);
    const hold = findForeignBlockHoldStart(rest);
    if (hold === null || from + hold >= tc.startIndex) {
      return null;
    }
    const start = from + hold;
    const close = FOREIGN_TOOL_CALL_CLOSE_RE.exec(rest.slice(hold));
    const end = close ? start + close.index + close[0].length : text.length;
    if (end <= tc.startIndex) {
      // Closed before the tag: plain text before the call handles it.
      from = end;
      continue;
    }
    const block = text.slice(start, end);
    const calls = recoverGatedForeignCalls(block, tools);
    const dropSensitive =
      !(calls || close) && toolCallTextHasPrototypeSensitiveKey(block);
    if (!(calls || dropSensitive)) {
      return null;
    }
    addTextOrForeignToolCalls(
      text.slice(currentIndex, start),
      processedElements,
      tools
    );
    processedElements.push(...(calls ?? []));
    return end;
  }
  return null;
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
  let parseText = text;

  let toolCalls = findToolCalls(parseText, toolNames);
  if (toolCalls.length === 0) {
    const repaired = tryRepairXmlSelfClosingRootWithBody(parseText, toolNames);
    if (repaired) {
      const repairedCalls = findToolCalls(repaired, toolNames);
      if (repairedCalls.length > 0) {
        parseText = repaired;
        toolCalls = repairedCalls;
      }
    }
  }

  for (let i = 0; i < toolCalls.length; i += 1) {
    const tc = toolCalls[i];
    if (tc.startIndex < currentIndex) {
      continue;
    }
    const foreignEnd = consumeForeignBlockAroundTag(
      parseText,
      currentIndex,
      tc,
      processedElements,
      tools
    );
    if (foreignEnd !== null) {
      currentIndex = foreignEnd;
      toolCalls = findToolCalls(parseText, toolNames, foreignEnd);
      i = -1;
      continue;
    }
    currentIndex = processToolCallMatch(
      parseText,
      tc,
      currentIndex,
      processedElements,
      tools,
      options
    );
  }

  if (currentIndex < parseText.length) {
    addTextOrForeignToolCalls(
      parseText.slice(currentIndex),
      processedElements,
      tools
    );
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
