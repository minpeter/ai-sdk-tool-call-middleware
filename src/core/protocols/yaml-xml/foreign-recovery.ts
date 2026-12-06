import type {
  LanguageModelV4Content,
  LanguageModelV4FunctionTool,
} from "@ai-sdk/provider";
import { xmlNameCharsEndAt } from "../../../shared/xml-name";
import { addTextSegment } from "../../utils/primitives/protocol-utils";
import { WHITESPACE_REGEX } from "../../utils/primitives/regex-constants";
import { recoverMarkupOnlyForeignToolCalls } from "../../utils/recovery/generated-text-json-recovery";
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

type ForeignToolCallOpenInspection =
  | { kind: "hold"; start: number }
  | { kind: "reject-until"; nextIndex: number }
  | { kind: "skip"; nextIndex: number };

function inspectForeignToolCallOpen(
  buffer: string,
  lower: string,
  start: number
): ForeignToolCallOpenInspection {
  const afterMarker = start + FOREIGN_TOOL_CALL_OPEN_MARKER.length;
  if (!isForeignToolCallOpenAt(lower, start)) {
    return { kind: "skip", nextIndex: afterMarker };
  }
  const tagEnd = lower.indexOf(">", afterMarker);
  if (tagEnd === -1) {
    return { kind: "hold", start };
  }
  const payloadStart = skipWhitespaceInLowercaseText(lower, tagEnd + 1);
  if (payloadStart >= lower.length) {
    return { kind: "hold", start };
  }
  const payloadStartChar = buffer[payloadStart];
  if (payloadStartChar === "{" || payloadStartChar === "[") {
    return { kind: "hold", start };
  }
  // Every `<tool_call` before `tagEnd` shares the same `>` and non-JSON tail,
  // and `[tagEnd + 1, payloadStart)` is whitespace, so none of them can hold.
  return { kind: "reject-until", nextIndex: payloadStart };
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
    const inspection = inspectForeignToolCallOpen(buffer, lower, start);
    if (inspection.kind === "hold") {
      return inspection.start;
    }
    searchIndex = inspection.nextIndex;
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
function scanJsonForeignCloseTag(
  text: string,
  lower: string,
  payloadStart: number
): { index: number; length: number } | null {
  let inString = false;
  let escaped = false;
  const closeAtRe = new RegExp(FOREIGN_TOOL_CALL_CLOSE_RE.source, "iy");
  for (let i = payloadStart; i < text.length; i += 1) {
    const ch = text[i];
    if (inString) {
      if (escaped) {
        escaped = false;
      } else if (ch === "\\") {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }
    if (ch === '"') {
      inString = true;
      continue;
    }
    if (ch === "<") {
      closeAtRe.lastIndex = i;
      const match = closeAtRe.exec(lower);
      if (match) {
        return { index: i, length: match[0].length };
      }
    }
  }
  return null;
}

export function findForeignToolCallCloseMatch(
  text: string,
  lower: string,
  openStart: number
): { index: number; length: number } | null {
  const afterMarker = openStart + FOREIGN_TOOL_CALL_OPEN_MARKER.length;
  const tagEnd = lower.indexOf(">", afterMarker);
  if (tagEnd === -1) {
    return null;
  }
  const payloadStart = skipWhitespaceInLowercaseText(lower, tagEnd + 1);
  const payloadChar = text[payloadStart];
  if (payloadChar === "{" || payloadChar === "[") {
    return scanJsonForeignCloseTag(text, lower, payloadStart);
  }
  const closeMatch = FOREIGN_TOOL_CALL_CLOSE_RE.exec(lower.slice(tagEnd + 1));
  return closeMatch
    ? {
        index: tagEnd + 1 + closeMatch.index,
        length: closeMatch[0].length,
      }
    : null;
}

export function createForeignBlockFinder(text: string): ForeignBlockFinder {
  let lower: string | null = null;
  const openRe = new RegExp(FOREIGN_TOOL_CALL_OPEN_MARKER, "gi");
  let openFrom = -1;
  let openAt: number | null = null;
  let closeFrom = -1;
  let closeAt: { index: number; length: number } | null = null;
  let rejectedFrom = -1;
  let rejectedUntil = -1;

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
      if (
        rejectedFrom >= 0 &&
        cursor >= rejectedFrom &&
        cursor < rejectedUntil
      ) {
        cursor = rejectedUntil;
      }
      while (cursor < before) {
        const start = nextOpenMarker(cursor);
        if (start === null || start >= before) {
          return null;
        }
        // Marker letters are ASCII, and the checks after it only read
        // `>`, blanks, `{` and `[`, so the original text works as `lower`.
        const inspection = inspectForeignToolCallOpen(text, text, start);
        if (inspection.kind === "hold") {
          return inspection.start;
        }
        if (inspection.kind === "reject-until") {
          rejectedFrom = start;
          rejectedUntil = inspection.nextIndex;
        }
        cursor = inspection.nextIndex;
      }
      return null;
    },
    closeAfter(from) {
      if (closeFrom === from) {
        return closeAt;
      }
      lower ??= lowerAsciiForMarkers(text);
      closeAt = findForeignToolCallCloseMatch(text, lower, from);
      closeFrom = from;
      return closeAt;
    },
  };
}

function isForeignJsonToolCallBlock(block: string): boolean {
  const lower = lowerAsciiForMarkers(block);
  if (!lower.startsWith(FOREIGN_TOOL_CALL_OPEN_MARKER)) {
    return false;
  }
  const afterMarker = FOREIGN_TOOL_CALL_OPEN_MARKER.length;
  if (!isForeignToolCallOpenAt(lower, 0)) {
    return false;
  }
  const tagEnd = lower.indexOf(">", afterMarker);
  if (tagEnd === -1) {
    return false;
  }
  const payloadStart = skipWhitespaceInLowercaseText(lower, tagEnd + 1);
  if (payloadStart >= block.length) {
    return false;
  }
  const ch = block[payloadStart];
  return ch === "{" || ch === "[";
}

/**
 * Runs the shared JSON recovery over a foreign block and applies the
 * strictness gate: the block must open a JSON payload (matching stream
 * holdback), at least one call must resolve, and any leftover text must
 * be markup-only. Returns null when the block should stay plain text.
 */
export function recoverGatedForeignCalls(
  block: string,
  tools: LanguageModelV4FunctionTool[]
): ForeignToolCallPart[] | null {
  if (!isForeignJsonToolCallBlock(block)) {
    return null;
  }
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
  const lower = lowerAsciiForMarkers(segment);
  let cursor = 0;

  while (cursor < segment.length) {
    const relStart = findForeignToolCallOpenStart(lower.slice(cursor));
    if (relStart === -1) {
      addTextSegment(segment.slice(cursor), processedElements);
      return;
    }
    const start = cursor + relStart;
    if (start > cursor) {
      addTextSegment(segment.slice(cursor, start), processedElements);
    }
    const closeMatch = findForeignToolCallCloseMatch(segment, lower, start);
    const end = closeMatch
      ? closeMatch.index + closeMatch.length
      : segment.length;
    const block = segment.slice(start, end);
    const calls = recoverGatedForeignCalls(block, tools);
    if (calls) {
      processedElements.push(...calls);
    } else if (!toolCallTextHasPrototypeSensitiveKey(block)) {
      addTextSegment(block, processedElements);
    }
    cursor = end;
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
