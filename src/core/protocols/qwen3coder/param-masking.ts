import { unescapeXml } from "../../../shared/xml-escape";
import {
  isAsciiWhitespace,
  QWEN3CODER_TOOL_PARSER_CALL_TAG_NAMES,
  QWEN3CODER_TOOL_PARSER_PARAM_TAG_NAMES,
  skipAsciiWhitespace,
  toLowerCaseSameLength,
} from "./call-syntax";
import { parseCloseTagTailAfterName } from "./param-tag-closing";
import {
  findTagEndIndex,
  getAttributeValue,
  parseShorthandValue,
} from "./param-tag-primitives";

interface OpenParamFrame {
  contentStart: number;
  isNamed: boolean;
  nestedCallDepth: number;
  paramNameLower: string | null;
  sawUnmatchedCallClose: boolean;
}

function readKnownTagName(
  lower: string,
  nameStart: number,
  allowedNames: ReadonlySet<string>
): { nameEnd: number; tagName: string } | null {
  let i = nameStart;
  while (i < lower.length) {
    const ch = lower[i] ?? "";
    if (isAsciiWhitespace(ch) || ch === ">" || ch === "/" || ch === "=") {
      break;
    }
    i += 1;
  }
  const tagName = lower.slice(nameStart, i);
  return allowedNames.has(tagName) ? { nameEnd: i, tagName } : null;
}

function readParamTagName(
  lower: string,
  nameStart: number
): { nameEnd: number; tagName: string } | null {
  return readKnownTagName(
    lower,
    nameStart,
    QWEN3CODER_TOOL_PARSER_PARAM_TAG_NAMES
  );
}

function tryReadCallCloseEnd(lower: string, afterSlash: number): number | null {
  const nameStart = skipAsciiWhitespace(lower, afterSlash);
  const parsed = readKnownTagName(
    lower,
    nameStart,
    QWEN3CODER_TOOL_PARSER_CALL_TAG_NAMES
  );
  if (!parsed) {
    return null;
  }
  const gt = skipAsciiWhitespace(lower, parsed.nameEnd);
  return lower[gt] === ">" ? gt + 1 : null;
}

function extractNamedParamLower(
  openTag: string,
  tagNameLower: string
): string | null {
  const shorthand = parseShorthandValue(openTag, tagNameLower);
  if (shorthand !== null) {
    const trimmed = unescapeXml(shorthand).trim();
    if (trimmed.length > 0) {
      return toLowerCaseSameLength(trimmed);
    }
  }
  const nameAttr = getAttributeValue(openTag, "name");
  if (nameAttr !== null && nameAttr.trim().length > 0) {
    return toLowerCaseSameLength(nameAttr.trim());
  }
  return null;
}

function tryReadParamCloseEnd(
  lower: string,
  afterSlash: number
): {
  closeEnd: number;
  closeParamNameLower: string | null;
  tagName: string;
} | null {
  const nameStart = skipAsciiWhitespace(lower, afterSlash);
  const parsed = readParamTagName(lower, nameStart);
  if (!parsed) {
    return null;
  }
  const tail = parseCloseTagTailAfterName(lower, parsed.nameEnd);
  if (!tail) {
    return null;
  }
  return {
    closeEnd: tail.gt + 1,
    closeParamNameLower: tail.closeParamNameLower,
    tagName: parsed.tagName,
  };
}

function mergeAndApplyMaskSpans(
  maskedText: string,
  spans: Array<{ end: number; start: number }>
): string {
  if (spans.length === 0) {
    return maskedText;
  }
  spans.sort((a, b) => a.start - b.start || a.end - b.end);
  const parts: string[] = [];
  let cursor = 0;
  for (const span of spans) {
    if (span.end <= cursor) {
      continue;
    }
    const start = Math.max(span.start, cursor);
    if (start > cursor) {
      parts.push(maskedText.slice(cursor, start));
    }
    parts.push(" ".repeat(span.end - start));
    cursor = span.end;
  }
  if (cursor < maskedText.length) {
    parts.push(maskedText.slice(cursor));
  }
  return parts.join("");
}

function pushOpenParamFrame(
  stacks: Map<string, OpenParamFrame[]>,
  tagName: string,
  openTag: string,
  contentStart: number
): void {
  if (openTag.trimEnd().endsWith("/>")) {
    return;
  }
  let stack = stacks.get(tagName);
  if (!stack) {
    stack = [];
    stacks.set(tagName, stack);
  }
  const paramNameLower = extractNamedParamLower(openTag, tagName);
  stack.push({
    contentStart,
    isNamed: paramNameLower !== null,
    nestedCallDepth: 0,
    paramNameLower,
    sawUnmatchedCallClose: false,
  });
}

function noteCallCloseInOpenParams(
  stacks: Map<string, OpenParamFrame[]>
): void {
  for (const stack of stacks.values()) {
    for (const frame of stack) {
      if (frame.nestedCallDepth > 0) {
        frame.nestedCallDepth -= 1;
      } else {
        frame.sawUnmatchedCallClose = true;
      }
    }
  }
}

function noteCallOpenInOpenParams(stacks: Map<string, OpenParamFrame[]>): void {
  for (const [tagName, stack] of stacks.entries()) {
    const kept: OpenParamFrame[] = [];
    for (const frame of stack) {
      if (frame.sawUnmatchedCallClose) {
        continue;
      }
      frame.nestedCallDepth += 1;
      kept.push(frame);
    }
    if (kept.length !== stack.length) {
      stacks.set(tagName, kept);
    }
  }
}

function appendUnclosedParamSpans(
  stacks: Map<string, OpenParamFrame[]>,
  end: number,
  spans: Array<{ end: number; start: number }>
): void {
  for (const stack of stacks.values()) {
    for (const frame of stack) {
      if (frame.isNamed && frame.contentStart < end) {
        spans.push({ start: frame.contentStart, end });
      }
    }
  }
}

function stripUnmatchedTrailingQuote(nameLower: string): string | null {
  if (
    nameLower.length > 1 &&
    (nameLower.endsWith('"') || nameLower.endsWith("'")) &&
    !nameLower.startsWith('"') &&
    !nameLower.startsWith("'")
  ) {
    return nameLower.slice(0, -1);
  }
  return null;
}

function matchesOpenParamClose(
  top: OpenParamFrame | undefined,
  closeParamNameLower: string | null,
  tagName: string
): boolean {
  if (closeParamNameLower === null) {
    return true;
  }
  if (top === undefined || top.paramNameLower === null) {
    return false;
  }
  if (
    closeParamNameLower === top.paramNameLower ||
    closeParamNameLower === tagName
  ) {
    return true;
  }
  const stripped = stripUnmatchedTrailingQuote(top.paramNameLower);
  return stripped !== null && closeParamNameLower === stripped;
}

function advanceParamScanAt(
  maskedText: string,
  lower: string,
  lt: number,
  stacks: Map<string, OpenParamFrame[]>,
  spans: Array<{ end: number; start: number }>
): number {
  const i = skipAsciiWhitespace(lower, lt + 1);
  if (i >= lower.length) {
    return lower.length;
  }
  if (lower[i] === "/") {
    const closed = tryReadParamCloseEnd(lower, i + 1);
    if (!closed) {
      const callCloseEnd = tryReadCallCloseEnd(lower, i + 1);
      if (callCloseEnd !== null) {
        noteCallCloseInOpenParams(stacks);
        return callCloseEnd;
      }
      return lt + 1;
    }
    const stack = stacks.get(closed.tagName);
    if (
      !matchesOpenParamClose(
        stack?.at(-1),
        closed.closeParamNameLower,
        closed.tagName
      )
    ) {
      return lt + 1;
    }
    const frame = stack?.pop();
    if (frame?.isNamed && lt > frame.contentStart) {
      spans.push({ start: frame.contentStart, end: lt });
    }
    return closed.closeEnd;
  }

  const parsedOpen = readParamTagName(lower, i);
  if (!parsedOpen) {
    const callOpen = readKnownTagName(
      lower,
      i,
      QWEN3CODER_TOOL_PARSER_CALL_TAG_NAMES
    );
    if (!callOpen) {
      return lt + 1;
    }
    const callOpenEnd = findTagEndIndex(maskedText, lt);
    if (callOpenEnd === null) {
      return lt + 1;
    }
    if (
      !maskedText
        .slice(lt, callOpenEnd + 1)
        .trimEnd()
        .endsWith("/>")
    ) {
      noteCallOpenInOpenParams(stacks);
    }
    return callOpenEnd + 1;
  }
  const openEnd = findTagEndIndex(maskedText, lt);
  if (openEnd === null) {
    return lt + 1;
  }
  pushOpenParamFrame(
    stacks,
    parsedOpen.tagName,
    maskedText.slice(lt, openEnd + 1),
    openEnd + 1
  );
  return openEnd + 1;
}

/**
 * Masks the interiors of named parameter tags (`<parameter=...>...</parameter>`,
 * `<parameter name="...">...</parameter>`, and aliases `param`/`argument`/`arg`)
 * with same-length spaces so outer call-boundary scanning (`TOOL_CALL_BLOCK_RE`,
 * `CALL_BLOCK_RE`, `consumeCall`) does not split a call on literal `<tool_call>`
 * or `</tool_call>` text inside a parameter value.
 *
 * Uses a single-pass per-tag stack so scanning stays strictly O(n) even on
 * unclosed or nested parameter tags. When `finalText` is false (mid-stream),
 * an open named parameter's trailing text is also masked until its close tag
 * arrives or the stream finishes.
 */
export function maskParamBodies(maskedText: string, finalText = true): string {
  if (!maskedText.includes("<")) {
    return maskedText;
  }
  const lower = toLowerCaseSameLength(maskedText);
  const stacks = new Map<string, OpenParamFrame[]>();
  const spans: Array<{ end: number; start: number }> = [];

  let pos = 0;
  while (pos < lower.length) {
    const lt = lower.indexOf("<", pos);
    if (lt === -1) {
      break;
    }
    pos = advanceParamScanAt(maskedText, lower, lt, stacks, spans);
  }

  if (!finalText) {
    appendUnclosedParamSpans(stacks, maskedText.length, spans);
  }

  return mergeAndApplyMaskSpans(maskedText, spans);
}

const NAMELESS_CALL_CHILD_NAME_OPEN_RE = /^<\s*(?:name|tool_name)(?=[\s/>])/i;
const NAMELESS_CALL_CHILD_NAME_PARTIAL_PREFIXES = ["<name", "<tool_name"];

export function classifyNamelessCallChildNameStart(
  rest: string,
  finishing: boolean
): "match" | "none" | "partial" {
  const trimmed = rest.trimStart();
  if (NAMELESS_CALL_CHILD_NAME_OPEN_RE.test(trimmed)) {
    return "match";
  }
  if (finishing) {
    return "none";
  }
  if (trimmed.length === 0) {
    return "partial";
  }
  const lower = trimmed.startsWith("<")
    ? `<${trimmed.slice(1).trimStart().toLowerCase()}`
    : trimmed.toLowerCase();
  return NAMELESS_CALL_CHILD_NAME_PARTIAL_PREFIXES.some((prefix) =>
    prefix.startsWith(lower)
  )
    ? "partial"
    : "none";
}

export function matchAllOutsideCdataAndParams(
  text: string,
  maskedOutsideParams: string,
  pattern: RegExp
): Array<{ index: number; text: string }> {
  const flags = pattern.flags.includes("g")
    ? pattern.flags
    : `${pattern.flags}g`;
  const matcher = new RegExp(pattern.source, flags);
  const matches: Array<{ index: number; text: string }> = [];
  let match = matcher.exec(maskedOutsideParams);
  while (match !== null) {
    if (match[0].length > 0) {
      matches.push({
        index: match.index,
        text: text.slice(match.index, match.index + match[0].length),
      });
    }
    match = matcher.exec(maskedOutsideParams);
  }
  return matches;
}
