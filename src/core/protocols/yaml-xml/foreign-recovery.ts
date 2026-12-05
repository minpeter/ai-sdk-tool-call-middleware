import type {
  LanguageModelV4Content,
  LanguageModelV4FunctionTool,
} from "@ai-sdk/provider";
import { xmlNameCharsEndAt } from "../../../shared/xml-name";
import { addTextSegment } from "../../utils/primitives/protocol-utils";
import { WHITESPACE_REGEX } from "../../utils/primitives/regex-constants";
import {
  recoverMarkupOnlyForeignToolCalls,
  recoverToolCallFromJsonCandidates,
} from "../../utils/recovery/generated-text-json-recovery";
import { toolCallTextHasPrototypeSensitiveKey } from "../../utils/security/prototype-sensitive-keys";

const FOREIGN_SALVAGE_MARKUP_ONLY_RE = /^\s*(?:<[^<>\n]*>\s*)*$/;

const FOREIGN_TOOL_CALL_BLOCK_RE =
  /<tool_call\b[^>]*>[\s\S]*?(?:<\/tool_call\s*>|$)/i;
export const FOREIGN_TOOL_CALL_CLOSE_RE = /<\/tool_call\s*>/i;
const FOREIGN_TOOL_CALL_OPEN_MARKER = "<tool_call";
const ASCII_UPPERCASE_RUN_RE = /[A-Z]+/g;

/**
 * Lowercases ASCII letters only, for case-insensitive search of the ASCII
 * markers. Indices into the result are indices into `text`; with
 * `toLowerCase()` they would shift after a character such as `İ`, whose
 * lowercase form is two code units.
 */
export function lowerAsciiForMarkers(text: string): string {
  return text.replace(ASCII_UPPERCASE_RUN_RE, (run) => run.toLowerCase());
}

export type ForeignToolCallPart = Extract<
  LanguageModelV4Content,
  { type: "tool-call" }
>;

function isForeignToolCallOpenAt(lower: string, start: number): boolean {
  // `<tool_call` must not continue as a longer name (`<tool_calls>`,
  // `<tool_call𐐀>`); read by code point so astral letters count.
  const afterMarker = start + FOREIGN_TOOL_CALL_OPEN_MARKER.length;
  return xmlNameCharsEndAt(lower, afterMarker) === afterMarker;
}

export function findForeignToolCallOpenStart(lower: string): number {
  let searchIndex = 0;
  while (searchIndex < lower.length) {
    const start = lower.indexOf(FOREIGN_TOOL_CALL_OPEN_MARKER, searchIndex);
    if (start === -1) {
      return -1;
    }
    if (isForeignToolCallOpenAt(lower, start)) {
      return start;
    }
    searchIndex = start + FOREIGN_TOOL_CALL_OPEN_MARKER.length;
  }
  return -1;
}

function skipWhitespaceInLowercaseText(lower: string, start: number): number {
  let cursor = start;
  while (cursor < lower.length && WHITESPACE_REGEX.test(lower[cursor] ?? "")) {
    cursor += 1;
  }
  return cursor;
}

function getForeignToolCallOpenHoldStart(
  buffer: string,
  lower: string,
  start: number
): number | null {
  if (!isForeignToolCallOpenAt(lower, start)) {
    return null;
  }
  const tagEnd = lower.indexOf(
    ">",
    start + FOREIGN_TOOL_CALL_OPEN_MARKER.length
  );
  if (tagEnd === -1) {
    return start;
  }
  const payloadStart = skipWhitespaceInLowercaseText(lower, tagEnd + 1);
  if (payloadStart >= lower.length) {
    return start;
  }
  const payloadStartChar = buffer[payloadStart];
  return payloadStartChar === "{" || payloadStartChar === "[" ? start : null;
}

function findForeignPartialToolCallSuffixStart(lower: string): number | null {
  const maxLen = Math.min(
    FOREIGN_TOOL_CALL_OPEN_MARKER.length - 1,
    lower.length
  );
  for (let len = maxLen; len > 0; len -= 1) {
    if (lower.endsWith(FOREIGN_TOOL_CALL_OPEN_MARKER.slice(0, len))) {
      return lower.length - len;
    }
  }
  return null;
}

export function findForeignBlockHoldStart(buffer: string): number | null {
  const lower = lowerAsciiForMarkers(buffer);
  let searchIndex = 0;
  while (searchIndex < lower.length) {
    const start = lower.indexOf(FOREIGN_TOOL_CALL_OPEN_MARKER, searchIndex);
    if (start === -1) {
      break;
    }
    const holdStart = getForeignToolCallOpenHoldStart(buffer, lower, start);
    if (holdStart !== null) {
      return holdStart;
    }
    searchIndex = start + FOREIGN_TOOL_CALL_OPEN_MARKER.length;
  }
  return findForeignPartialToolCallSuffixStart(lower);
}

export interface ForeignBlockFinder {
  /** The next `</tool_call>` at or after `from`, or null. */
  closeAfter: (from: number) => { index: number; length: number } | null;
  /**
   * The first open foreign block at or after `from` and before `before`
   * (see `findForeignBlockHoldStart`), or null. `from` should not decrease.
   */
  holdStartBetween: (from: number, before: number) => number | null;
}

/**
 * Foreign-block search over a whole generated text, for a caller that walks
 * it left to right: markers are matched in place (no lowercased copy of the
 * rest of the text per lookup), and the last close found is reused, so a
 * full pass stays linear.
 */
export function createForeignBlockFinder(text: string): ForeignBlockFinder {
  const openRe = new RegExp(FOREIGN_TOOL_CALL_OPEN_MARKER, "gi");
  const closeRe = new RegExp(FOREIGN_TOOL_CALL_CLOSE_RE.source, "gi");
  let openFrom = -1;
  let openAt: number | null = null;
  let closeFrom = -1;
  let closeAt: { index: number; length: number } | null = null;

  const nextOpenMarker = (from: number): number | null => {
    if (
      openFrom >= 0 &&
      from >= openFrom &&
      (openAt === null || from <= openAt)
    ) {
      return openAt;
    }
    openRe.lastIndex = from;
    openAt = openRe.exec(text)?.index ?? null;
    openFrom = from;
    return openAt;
  };

  return {
    holdStartBetween(from, before) {
      let cursor = from;
      while (cursor < before) {
        const start = nextOpenMarker(cursor);
        if (start === null || start >= before) {
          return null;
        }
        // Marker letters are ASCII, and the checks after it only read
        // `>`, blanks, `{` and `[`, so the original text works as `lower`.
        const hold = getForeignToolCallOpenHoldStart(text, text, start);
        if (hold !== null) {
          return hold;
        }
        cursor = start + FOREIGN_TOOL_CALL_OPEN_MARKER.length;
      }
      return null;
    },
    closeAfter(from) {
      if (
        closeFrom >= 0 &&
        from >= closeFrom &&
        (closeAt === null || from <= closeAt.index)
      ) {
        return closeAt;
      }
      closeRe.lastIndex = from;
      const match = closeRe.exec(text);
      closeAt = match ? { index: match.index, length: match[0].length } : null;
      closeFrom = from;
      return closeAt;
    },
  };
}

/**
 * Runs the shared JSON recovery over a foreign block and applies the
 * strictness gate: at least one call must resolve and any leftover text must
 * be markup-only. Returns null when the block should stay plain text.
 */
export function recoverGatedForeignCalls(
  block: string,
  tools: LanguageModelV4FunctionTool[]
): ForeignToolCallPart[] | null {
  return recoverMarkupOnlyForeignToolCalls(
    block,
    tools,
    FOREIGN_SALVAGE_MARKUP_ONLY_RE
  );
}

/**
 * Cross-format salvage: some models answer the YAML-XML prompt with
 * Hermes-style `<tool_call>` JSON payloads instead (observed live on IBM
 * Granite 4.0). Leftover text segments containing such blocks are re-scanned
 * with the shared JSON recovery before being emitted as plain text.
 */
export function addTextOrForeignToolCalls(
  segment: string,
  processedElements: LanguageModelV4Content[],
  tools: LanguageModelV4FunctionTool[]
): void {
  if (segment.length === 0) {
    return;
  }
  if (!FOREIGN_TOOL_CALL_BLOCK_RE.test(segment)) {
    addTextSegment(segment, processedElements);
    return;
  }
  const recovered = recoverToolCallFromJsonCandidates(segment, tools);
  if (!recovered?.some((part) => part.type === "tool-call")) {
    addForeignFallbackText(segment, processedElements);
    return;
  }
  for (const part of recovered) {
    if (part.type === "text") {
      addForeignFallbackText(part.text, processedElements);
    } else {
      processedElements.push(part);
    }
  }
}

export function addForeignFallbackText(
  segment: string,
  processedElements: LanguageModelV4Content[]
): void {
  const blockRegex = new RegExp(FOREIGN_TOOL_CALL_BLOCK_RE.source, "gi");
  let cursor = 0;
  for (const match of segment.matchAll(blockRegex)) {
    const block = match[0] ?? "";
    const start = match.index ?? 0;
    if (start > cursor) {
      addTextSegment(segment.slice(cursor, start), processedElements);
    }
    if (!toolCallTextHasPrototypeSensitiveKey(block)) {
      addTextSegment(block, processedElements);
    }
    cursor = start + block.length;
  }
  if (cursor < segment.length) {
    addTextSegment(segment.slice(cursor), processedElements);
  }
}
