import type {
  LanguageModelV4FunctionTool,
  LanguageModelV4StreamPart,
} from "@ai-sdk/provider";
import { generateToolCallId } from "../../utils/primitives/id";
import { emitToolInputProgressDelta } from "../../utils/streaming/tool-input-streaming";
import type {
  ParserOptions,
  ProtocolToolCallResolver,
} from "../protocol-interface";
import type { JsonDepthScanState } from "./json-nesting-guard";
import {
  consumeExistingJsonString,
  consumeJsonObjectDepth,
} from "./json-nesting-guard";
import {
  isUnquotedRjsonKeyStart,
  parseQuotedObjectKey,
  parseUnquotedObjectKey,
  previousSignificantChar,
  readStrictJsonPropertyCandidate,
  skipJsonComment,
  skipJsonWhitespace,
} from "./json-object-key-scanner";

export interface StreamState {
  activeToolInput: {
    id: string;
    toolName: string;
    emittedInput: string;
  } | null;
  buffer: string;
  currentTextId: string | null;
  currentToolCallJson: string;
  /**
   * True while chunks were accumulated into `buffer` without running the
   * boundary scan (see toolCallScanDeferUntilLength). A catch-up scan must
   * run before finish reconciliation so deferred close tags are observed.
   */
  hasDeferredToolCallScan: boolean;
  hasEmittedTextStart: boolean;
  isInsideToolCall: boolean;
  pendingToolInputProgressTimer?: ReturnType<typeof setTimeout> | null;
  pendingToolInputProgressVersion: number;
  /**
   * Tail of the already-buffered content used to detect boundary tags that
   * span deferred chunks (at most max(tag length) - 1 chars).
   */
  toolCallScanCarry: string;
  /**
   * Amortizes full rescans of the accumulated tool-call JSON. While inside a
   * tool call, every chunk used to rescan `currentToolCallJson + buffer`
   * from position 0 (RJSON-aware boundary scan) plus recompute streaming
   * progress — O(total) per chunk and quadratic overall. Once the combined
   * length exceeds a threshold, scans only run after ~1/8 growth; geometric
   * spacing keeps total scan work linear. Null when no scan has happened yet.
   */
  toolCallScanDeferUntilLength: number | null;
}

export type StreamController =
  TransformStreamDefaultController<LanguageModelV4StreamPart>;

export interface TagProcessingContext {
  controller: StreamController;
  options?: ParserOptions;
  resolveToolCall: ProtocolToolCallResolver;
  state: StreamState;
  toolCallEnd: string;
  toolCallStart: string;
  tools: LanguageModelV4FunctionTool[];
}

const WHITESPACE_JSON_REGEX = /\s/;

// biome-ignore lint/complexity/noExcessiveCognitiveComplexity: Streaming JSON key/value scanning requires explicit string-depth state tracking.
function findTopLevelPropertyValueStart(
  text: string,
  property: string
): number | null {
  const objectStart = skipJsonWhitespace(text, 0);
  if (objectStart >= text.length || text.charAt(objectStart) !== "{") {
    return null;
  }

  let depth = 0;
  let quoteChar: string | null = null;
  let escaping = false;

  for (let index = objectStart; index < text.length; index += 1) {
    const char = text.charAt(index);

    if (quoteChar) {
      if (escaping) {
        escaping = false;
        continue;
      }
      if (char === "\\") {
        escaping = true;
        continue;
      }
      if (char === quoteChar) {
        quoteChar = null;
      }
      continue;
    }

    const commentEnd = skipJsonComment(text, index);
    if (commentEnd !== null) {
      index = commentEnd;
      continue;
    }

    if (char === "{") {
      depth += 1;
      continue;
    }
    if (char === "}") {
      depth = Math.max(0, depth - 1);
      continue;
    }

    if (depth !== 1) {
      if (char === '"' || char === "'") {
        quoteChar = char;
      }
      continue;
    }

    let parsedKey: { key: string; end: number } | null = null;
    if (char === '"' || char === "'") {
      parsedKey = parseQuotedObjectKey(text, index);
    } else {
      if (!isUnquotedRjsonKeyStart(char)) {
        continue;
      }
      const previous = previousSignificantChar(text, index);
      if (previous !== "{" && previous !== ",") {
        continue;
      }
      parsedKey = parseUnquotedObjectKey(text, index);
    }

    if (!parsedKey) {
      return null;
    }

    let valueCursor = skipJsonWhitespace(text, parsedKey.end + 1);
    if (valueCursor >= text.length || text.charAt(valueCursor) !== ":") {
      index = parsedKey.end;
      continue;
    }

    valueCursor = skipJsonWhitespace(text, valueCursor + 1);
    if (parsedKey.key === property) {
      return valueCursor < text.length ? valueCursor : null;
    }

    index = valueCursor - 1;
  }

  return null;
}

export function findStrictTopLevelJsonPropertyValueStart(
  text: string,
  property: string
): number | null {
  const objectStart = skipJsonWhitespace(text, 0);
  if (objectStart >= text.length || text.charAt(objectStart) !== "{") {
    return null;
  }

  const state: JsonDepthScanState = {
    depth: 0,
    escaping: false,
    inString: false,
  };

  for (let index = objectStart; index < text.length; index += 1) {
    const char = text.charAt(index);

    if (consumeExistingJsonString(state, char)) {
      continue;
    }
    if (consumeJsonObjectDepth(state, char)) {
      continue;
    }
    if (char !== '"') {
      continue;
    }
    if (state.depth !== 1) {
      state.inString = true;
      continue;
    }

    const candidate = readStrictJsonPropertyCandidate(text, index);
    if (candidate === null) {
      return null;
    }
    if (candidate.key === property) {
      return candidate.valueStart !== undefined &&
        candidate.valueStart < text.length
        ? candidate.valueStart
        : null;
    }
    index = candidate.nextIndex;
  }

  return null;
}

function extractTopLevelStringProperty(
  text: string,
  property: string
): string | undefined {
  const valueStart = findTopLevelPropertyValueStart(text, property);
  if (valueStart == null || valueStart >= text.length) {
    return;
  }
  if (text.charAt(valueStart) !== '"') {
    return;
  }

  let valueEnd = valueStart + 1;
  let escaped = false;
  while (valueEnd < text.length) {
    const char = text.charAt(valueEnd);
    if (escaped) {
      escaped = false;
    } else if (char === "\\") {
      escaped = true;
    } else if (char === '"') {
      return text.slice(valueStart + 1, valueEnd);
    }
    valueEnd += 1;
  }
}

export function extractStrictTopLevelStringProperty(
  text: string,
  property: string
): string | undefined {
  const valueStart = findStrictTopLevelJsonPropertyValueStart(text, property);
  if (valueStart == null || valueStart >= text.length) {
    return;
  }
  if (text.charAt(valueStart) !== '"') {
    return;
  }

  let valueEnd = valueStart + 1;
  let escaped = false;
  while (valueEnd < text.length) {
    const char = text.charAt(valueEnd);
    if (escaped) {
      escaped = false;
    } else if (char === "\\") {
      escaped = true;
    } else if (char === '"') {
      return text.slice(valueStart + 1, valueEnd);
    }
    valueEnd += 1;
  }
}

// biome-ignore lint/complexity/noExcessiveCognitiveComplexity: Streaming JSON value slicing must handle nested arrays/objects and escaped strings.
function extractJsonValueSlice(
  text: string,
  valueStart: number
): {
  text: string;
  complete: boolean;
} | null {
  if (valueStart >= text.length) {
    return null;
  }

  const first = text.charAt(valueStart);
  if (first === "{" || first === "[") {
    const stack: string[] = [first];
    let inString = false;
    let escaped = false;

    for (let index = valueStart + 1; index < text.length; index += 1) {
      const char = text.charAt(index);
      if (inString) {
        if (escaped) {
          escaped = false;
        } else if (char === "\\") {
          escaped = true;
        } else if (char === '"') {
          inString = false;
        }
        continue;
      }

      if (char === '"') {
        inString = true;
        continue;
      }

      if (char === "{" || char === "[") {
        stack.push(char);
        continue;
      }

      if (char === "}" || char === "]") {
        const open = stack.at(-1);
        if ((open === "{" && char === "}") || (open === "[" && char === "]")) {
          stack.pop();
          if (stack.length === 0) {
            return {
              text: text.slice(valueStart, index + 1),
              complete: true,
            };
          }
        }
      }
    }

    return {
      text: text.slice(valueStart),
      complete: false,
    };
  }

  if (first === '"') {
    let escaped = false;
    for (let index = valueStart + 1; index < text.length; index += 1) {
      const char = text.charAt(index);
      if (escaped) {
        escaped = false;
      } else if (char === "\\") {
        escaped = true;
      } else if (char === '"') {
        return {
          text: text.slice(valueStart, index + 1),
          complete: true,
        };
      }
    }
    return {
      text: text.slice(valueStart),
      complete: false,
    };
  }

  let index = valueStart;
  while (index < text.length) {
    const char = text.charAt(index);
    if (char === "," || char === "}" || WHITESPACE_JSON_REGEX.test(char)) {
      break;
    }
    index += 1;
  }

  return {
    text: text.slice(valueStart, index),
    complete: index < text.length,
  };
}

export function extractStreamingToolCallProgress(toolCallJson: string): {
  toolName: string | undefined;
  argumentsText: string | undefined;
  argumentsComplete: boolean;
} {
  const toolName = extractTopLevelStringProperty(toolCallJson, "name");
  const argsValueStart = findTopLevelPropertyValueStart(
    toolCallJson,
    "arguments"
  );
  if (argsValueStart == null) {
    return {
      toolName,
      argumentsText: undefined,
      argumentsComplete: false,
    };
  }

  const argsSlice = extractJsonValueSlice(toolCallJson, argsValueStart);
  return {
    toolName,
    argumentsText: argsSlice?.text,
    argumentsComplete: argsSlice?.complete ?? false,
  };
}

export function ensureToolInputStart(
  state: StreamState,
  controller: StreamController,
  toolName: string
) {
  if (!state.activeToolInput) {
    const id = generateToolCallId();
    state.activeToolInput = {
      id,
      toolName,
      emittedInput: "",
    };
    controller.enqueue({
      type: "tool-input-start",
      id,
      toolName,
    } as LanguageModelV4StreamPart);
  }
}

export function emitToolInputDelta(
  state: StreamState,
  controller: StreamController,
  fullInput: string
) {
  const active = state.activeToolInput;
  if (!active) {
    return;
  }

  emitToolInputProgressDelta({
    controller,
    id: active.id,
    state: active,
    fullInput,
    mode: "full-json",
  });
}
