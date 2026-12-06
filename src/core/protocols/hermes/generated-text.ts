import type {
  LanguageModelV4Content,
  LanguageModelV4FunctionTool,
} from "@ai-sdk/provider";
import { generateToolCallId } from "../../utils/primitives/id";
import { addTextSegment } from "../../utils/primitives/protocol-utils";
import { extractSensitiveIncompleteToolCallDropSpans } from "../../utils/recovery/generated-text-sensitive-candidates";
import type {
  ParserOptions,
  ProtocolToolCallResolver,
} from "../protocol-interface";
import { findNextToolCallSpan } from "./call-boundary";
import { processToolCallJson } from "./call-parsing";
import { containsTagOutsideRjsonStrings } from "./json-nesting-guard";
import {
  recoverCompleteCallArrayBeforePartialEnd,
  recoverCompleteKnownCallBeforeNestedStart,
  salvageCompleteToolCallsFromUnclosedBody,
  stripPartialToolCallEnd,
} from "./stream-lifecycle";

function dropSensitiveOrphanToolCall(options: {
  currentIndex: number;
  processedElements: LanguageModelV4Content[];
  spanStartIndex: number;
  text: string;
  tools: LanguageModelV4FunctionTool[];
}): number | null {
  const sensitiveDrop = extractSensitiveIncompleteToolCallDropSpans(
    options.text.slice(options.spanStartIndex),
    options.tools
  ).find((dropSpan) => dropSpan.startIndex === 0);
  if (!sensitiveDrop) {
    return null;
  }
  if (options.spanStartIndex > options.currentIndex) {
    addTextSegment(
      options.text.slice(options.currentIndex, options.spanStartIndex),
      options.processedElements
    );
  }
  return options.spanStartIndex + sensitiveDrop.endIndex;
}

function handleOrphanToolCallSpan(options: {
  currentIndex: number;
  nestedStartIndex?: number;
  processedElements: LanguageModelV4Content[];
  spanStartIndex: number;
  text: string;
  toolCallEnd: string;
  toolCallStart: string;
  tools: LanguageModelV4FunctionTool[];
  resolveToolCall: ProtocolToolCallResolver;
}): number {
  const dropEndIndex = dropSensitiveOrphanToolCall(options);
  if (dropEndIndex !== null) {
    return dropEndIndex;
  }

  const bodyStart = options.spanStartIndex + options.toolCallStart.length;
  if (options.nestedStartIndex !== undefined) {
    const recoveredCall = recoverCompleteKnownCallBeforeNestedStart(
      options.text.slice(bodyStart, options.nestedStartIndex),
      options.tools,
      options.resolveToolCall
    );
    if (recoveredCall) {
      if (options.spanStartIndex > options.currentIndex) {
        addTextSegment(
          options.text.slice(options.currentIndex, options.spanStartIndex),
          options.processedElements
        );
      }
      options.processedElements.push({
        type: "tool-call",
        toolCallId: generateToolCallId(),
        toolName: recoveredCall.toolName,
        input: recoveredCall.input,
      });
      return options.nestedStartIndex;
    }
  }
  const arrayRecovery = recoverCompleteCallArrayBeforePartialEnd(
    options.text.slice(bodyStart),
    options.toolCallEnd,
    options.tools,
    options.resolveToolCall
  );
  const { recoveredCalls } = arrayRecovery;
  if (recoveredCalls && recoveredCalls.length > 0) {
    if (options.spanStartIndex > options.currentIndex) {
      addTextSegment(
        options.text.slice(options.currentIndex, options.spanStartIndex),
        options.processedElements
      );
    }
    for (const recoveredCall of recoveredCalls) {
      options.processedElements.push({
        type: "tool-call",
        toolCallId: generateToolCallId(),
        toolName: recoveredCall.toolName,
        input: recoveredCall.input,
      });
    }
    return options.text.length;
  }

  const skipTo = options.spanStartIndex + options.toolCallStart.length;
  if (skipTo > options.currentIndex) {
    addTextSegment(
      options.text.slice(options.currentIndex, skipTo),
      options.processedElements
    );
  }
  return skipTo;
}

function findUnclosedJsonToolCallStart(
  text: string,
  span: NonNullable<ReturnType<typeof findNextToolCallSpan>>,
  tools: LanguageModelV4FunctionTool[]
): number | null {
  if (span.found || span.nestedStartIndex !== undefined) {
    return null;
  }
  const { startIdx: startIndex } = span;
  if (
    extractSensitiveIncompleteToolCallDropSpans(
      text.slice(startIndex),
      tools
    ).some((dropSpan) => dropSpan.startIndex === 0)
  ) {
    return null;
  }
  return startIndex;
}

/**
 * The final `<tool_call>` never closed. Like the stream parser at finish,
 * keep calls whose JSON is complete and whose leftovers are only markup
 * (`{…}</｜DSML｜ parameter>`, `{…}</think>`, `{…}<tool_call>{…}`).
 * Truncated JSON never resolves, so it stays text. A start tag inside a
 * string value is argument text, so it does not skip the resolver.
 */
function recoverUnclosedToolCalls(options: {
  body: string;
  resolveToolCall: ProtocolToolCallResolver;
  toolCallEnd: string;
  toolCallStart: string;
  tools: LanguageModelV4FunctionTool[];
}): { input: string; toolName: string }[] | null {
  const json = stripPartialToolCallEnd(options.body, options.toolCallEnd);
  if (!containsTagOutsideRjsonStrings(json, options.toolCallStart)) {
    const resolved = options.resolveToolCall(json, options.tools);
    if (resolved.ok) {
      return [{ input: resolved.input, toolName: resolved.toolName }];
    }
    const arrayRecovery = recoverCompleteCallArrayBeforePartialEnd(
      options.body,
      options.toolCallEnd,
      options.tools,
      options.resolveToolCall
    );
    if (
      arrayRecovery.recoveredCalls &&
      arrayRecovery.recoveredCalls.length > 0
    ) {
      return arrayRecovery.recoveredCalls;
    }
  }
  const salvaged = salvageCompleteToolCallsFromUnclosedBody(
    options.body,
    options.tools,
    options.toolCallEnd,
    options.resolveToolCall
  );
  return salvaged && salvaged.length > 0 ? salvaged : null;
}

function handleUnclosedJsonToolCallSpan(options: {
  currentIndex: number;
  lastEndTagIndex: number;
  processedElements: LanguageModelV4Content[];
  resolveToolCall: ProtocolToolCallResolver;
  text: string;
  toolCallEnd: string;
  toolCallStart: string;
  tools: LanguageModelV4FunctionTool[];
  unclosedRescanBudget: number;
  unclosedStartIndex: number;
}): { done: boolean; nextIndex: number; unclosedRescanBudget: number } {
  const {
    currentIndex,
    lastEndTagIndex,
    processedElements,
    resolveToolCall,
    text,
    toolCallEnd,
    toolCallStart,
    tools,
    unclosedStartIndex,
  } = options;
  const bodyStart = unclosedStartIndex + toolCallStart.length;
  const recoveredCalls = recoverUnclosedToolCalls({
    body: text.slice(bodyStart),
    resolveToolCall,
    toolCallEnd,
    toolCallStart,
    tools,
  });
  if (recoveredCalls) {
    if (unclosedStartIndex > currentIndex) {
      addTextSegment(
        text.slice(currentIndex, unclosedStartIndex),
        processedElements
      );
    }
    for (const call of recoveredCalls) {
      processedElements.push({
        type: "tool-call",
        toolCallId: generateToolCallId(),
        toolName: call.toolName,
        input: call.input,
      });
    }
    return {
      done: true,
      nextIndex: text.length,
      unclosedRescanBudget: options.unclosedRescanBudget,
    };
  }
  // If no closing tag exists anywhere after this unclosed opener, no later
  // closed `<tool_call>...</tool_call>` block can follow; stop in O(N).
  if (lastEndTagIndex < bodyStart) {
    return {
      done: true,
      nextIndex: currentIndex,
      unclosedRescanBudget: options.unclosedRescanBudget,
    };
  }
  // Unclosed span could not be recovered, but a closing tag appears later
  // (e.g. prose `<tool_call> Let's ...` trapped inside an unclosed quote or
  // comment). Advance past this opener while bounding total rescanning to O(N).
  const remainingBudget =
    options.unclosedRescanBudget - (text.length - bodyStart);
  let skipTo = bodyStart;
  if (remainingBudget <= 0) {
    const nextEndIdx = text.indexOf(toolCallEnd, bodyStart);
    const lastStartBeforeEnd =
      nextEndIdx === -1 ? -1 : text.lastIndexOf(toolCallStart, nextEndIdx - 1);
    if (lastStartBeforeEnd <= unclosedStartIndex) {
      return {
        done: true,
        nextIndex: currentIndex,
        unclosedRescanBudget: 0,
      };
    }
    skipTo = lastStartBeforeEnd;
  }
  if (skipTo > currentIndex) {
    addTextSegment(text.slice(currentIndex, skipTo), processedElements);
  }
  return {
    done: false,
    nextIndex: skipTo,
    unclosedRescanBudget: Math.max(0, remainingBudget),
  };
}

export function parseHermesGeneratedText({
  text,
  tools,
  options,
  toolCallStart,
  toolCallEnd,
  resolveToolCall,
}: {
  text: string;
  tools: LanguageModelV4FunctionTool[];
  options?: ParserOptions;
  toolCallStart: string;
  toolCallEnd: string;
  resolveToolCall: ProtocolToolCallResolver;
}): LanguageModelV4Content[] {
  const processedElements: LanguageModelV4Content[] = [];
  const lastEndTagIndex = text.lastIndexOf(toolCallEnd);
  let unclosedRescanBudget = Math.max(8192, text.length * 4);
  let currentIndex = 0;
  let searchFrom = 0;

  while (searchFrom < text.length) {
    const span = findNextToolCallSpan(
      text,
      searchFrom,
      toolCallStart,
      toolCallEnd
    );
    if (span === null) {
      break;
    }
    const unclosedStartIndex = findUnclosedJsonToolCallStart(text, span, tools);
    if (unclosedStartIndex !== null) {
      const outcome = handleUnclosedJsonToolCallSpan({
        currentIndex,
        lastEndTagIndex,
        processedElements,
        resolveToolCall,
        text,
        toolCallEnd,
        toolCallStart,
        tools,
        unclosedRescanBudget,
        unclosedStartIndex,
      });
      currentIndex = outcome.nextIndex;
      ({ unclosedRescanBudget } = outcome);
      if (outcome.done) {
        break;
      }
      searchFrom = currentIndex;
      continue;
    }

    if (!span.found) {
      currentIndex = handleOrphanToolCallSpan({
        currentIndex,
        nestedStartIndex: span.nestedStartIndex,
        processedElements,
        spanStartIndex: span.startIdx,
        text,
        toolCallEnd,
        toolCallStart,
        tools,
        resolveToolCall,
      });
      searchFrom = currentIndex;
      continue;
    }

    const toolCallJson = text.slice(span.jsonStart, span.endIdx);
    const fullMatch = text.slice(
      span.startIdx,
      span.endIdx + toolCallEnd.length
    );

    if (span.startIdx > currentIndex) {
      addTextSegment(
        text.slice(currentIndex, span.startIdx),
        processedElements
      );
    }

    processToolCallJson(
      toolCallJson,
      fullMatch,
      processedElements,
      tools,
      options,
      resolveToolCall
    );
    currentIndex = span.endIdx + toolCallEnd.length;
    searchFrom = currentIndex;
  }

  if (currentIndex < text.length) {
    addTextSegment(text.slice(currentIndex), processedElements);
  }

  return processedElements;
}

export function extractHermesToolCallSegments({
  text,
  toolCallStart,
  toolCallEnd,
}: {
  text: string;
  toolCallStart: string;
  toolCallEnd: string;
}): string[] {
  const segments: string[] = [];
  let searchFrom = 0;

  while (searchFrom < text.length) {
    const span = findNextToolCallSpan(
      text,
      searchFrom,
      toolCallStart,
      toolCallEnd
    );
    if (span === null) {
      break;
    }

    if (!span.found) {
      searchFrom = span.startIdx + toolCallStart.length;
      continue;
    }

    segments.push(text.slice(span.startIdx, span.endIdx + toolCallEnd.length));
    searchFrom = span.endIdx + toolCallEnd.length;
  }

  return segments;
}
