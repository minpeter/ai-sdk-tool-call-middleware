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
import type { ForeignBlockFinder } from "./foreign-recovery";
import {
  addTextOrForeignToolCalls,
  createForeignBlockFinder,
  recoverGatedForeignCalls,
} from "./foreign-recovery";
import {
  buildSchemaPropNameSet,
  parseYamlContent,
  safeYamlFailureCause,
} from "./parsing";
import type { ToolCallMatch } from "./tag-finding";
import { createToolCallReader, findToolCalls } from "./tag-finding";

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
 * A tool tag at `tagIndex` inside a foreign `<tool_call>{…}` JSON block that
 * opened before it (`"content": "literal <write_file> text"`): like the
 * stream parser, try the block first. Returns where the consumed block ends,
 * or null when the tool tag is parsed as a yaml-xml call.
 */
function consumeForeignBlockAroundTag(
  text: string,
  currentIndex: number,
  tagIndex: number,
  foreign: ForeignBlockFinder,
  processedElements: LanguageModelV4Content[],
  tools: LanguageModelV4FunctionTool[]
): number | null {
  let from = currentIndex;
  while (from < tagIndex) {
    const start = foreign.holdStartBetween(from, tagIndex);
    if (start === null) {
      return null;
    }
    const close = foreign.closeAfter(start);
    const end = close ? close.index + close.length : text.length;
    if (end <= tagIndex) {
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
  let reader = createToolCallReader(parseText, toolNames);

  if (reader.nextTag(0) === null) {
    const repaired = tryRepairXmlSelfClosingRootWithBody(parseText, toolNames);
    if (repaired) {
      const repairedReader = createToolCallReader(repaired, toolNames);
      if (repairedReader.nextTag(0) !== null) {
        parseText = repaired;
        reader = repairedReader;
      }
    }
  }

  // One left-to-right pass: a foreign block that swallows a tool tag moves
  // the search past it without reading the calls after it again.
  const foreign = createForeignBlockFinder(parseText);
  let searchIndex = 0;
  while (searchIndex < parseText.length) {
    const tag = reader.nextTag(searchIndex);
    if (tag === null) {
      break;
    }
    const foreignEnd = consumeForeignBlockAroundTag(
      parseText,
      currentIndex,
      tag.index,
      foreign,
      processedElements,
      tools
    );
    if (foreignEnd !== null) {
      currentIndex = foreignEnd;
      searchIndex = foreignEnd;
      continue;
    }
    const tc = reader.readCall(tag);
    if (tc === null) {
      break;
    }
    currentIndex = processToolCallMatch(
      parseText,
      tc,
      currentIndex,
      processedElements,
      tools,
      options
    );
    searchIndex = tc.endIndex;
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
