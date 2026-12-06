import type { LanguageModelV4FunctionTool } from "@ai-sdk/provider";
import { unescapeXml } from "../../../shared/xml-escape";
import { toolCallTextHasPrototypeSensitiveKey } from "../../utils/security/prototype-sensitive-keys";
import {
  buildSchemaParamNameMap,
  CALL_BLOCK_RE,
  findLastToolCallCloseIndex,
  isAsciiWhitespace,
  isTagBoundaryChar,
  mergeParamValue,
  NESTED_CALL_SHORTHAND_VALUE_RE,
  normalizeToolCallInnerOpenVariants,
  skipAsciiWhitespace,
  TOOL_CALL_CLOSE_RE,
  TOOL_CALL_OPEN_RE,
} from "./call-syntax";
import { cdataMaskedLower, matchAllOutsideCdata } from "./cdata";
import type { Qwen3CoderParamTagOptions } from "./param-tag-parsing";
import { parseQwen3CoderToolParserParamTagAt } from "./param-tag-parsing";
import {
  findClosingTagEnd,
  findTagEndIndex,
  getAttributeValue,
  getOpeningTag,
  getShorthandValue,
  normalizeXmlTextValue,
  toSupportedCallEndTagName,
} from "./param-tag-primitives";
import {
  createQwen3CoderParamAllowsArrayOf,
  createQwen3CoderParamValueKindOf,
} from "./value-decoding";

/**
 * Qwen3Coder call payload parsing and tool-name salvage.
 */

/**
 * One parsed call. `truncated` marks a call the model output ends inside of
 * (cut inside a parameter value or tag); callers drop it rather than run it
 * with a partial value. `raw` is the call's markup, for the dropped text.
 */
export interface Qwen3CoderParsedCall {
  args: Record<string, unknown>;
  raw?: string;
  toolName: string;
  truncated?: true;
}
export function extractShorthandToolNameFromRaw(
  rawText: string
): string | null {
  const match = NESTED_CALL_SHORTHAND_VALUE_RE.exec(rawText);
  const value = match?.[1] ?? match?.[2] ?? match?.[3];
  if (!value) {
    return null;
  }
  const normalized = unescapeXml(value).trim();
  return normalized.length > 0 ? normalized : null;
}

function extractFirstTagText(xml: string, tagName: string): string | null {
  const lower = cdataMaskedLower(xml);
  const tagLower = tagName.toLowerCase();

  let index = 0;
  while (true) {
    const lt = lower.indexOf("<", index);
    if (lt === -1) {
      return null;
    }

    const i = skipAsciiWhitespace(lower, lt + 1);
    if (i >= lower.length || lower[i] === "/") {
      index = lt + 1;
      continue;
    }

    if (!lower.startsWith(tagLower, i)) {
      index = lt + 1;
      continue;
    }

    const afterName = i + tagLower.length;
    const boundary = lower[afterName] ?? "";
    if (boundary && !isTagBoundaryChar(boundary)) {
      index = lt + 1;
      continue;
    }

    const openEnd = findTagEndIndex(xml, lt);
    if (openEnd == null) {
      return null;
    }
    const contentStart = openEnd + 1;
    const close = findClosingTagEnd(lower, contentStart, tagLower);
    if (!close) {
      return null;
    }
    return normalizeXmlTextValue(xml.slice(contentStart, close.start));
  }
}

function extractToolCallInnerXml(segment: string): {
  inner: string;
  outerOpenTag: string;
} | null {
  const masked = cdataMaskedLower(segment);
  const openMatch = TOOL_CALL_OPEN_RE.exec(masked);
  const closeMatch = TOOL_CALL_CLOSE_RE.exec(masked);
  if (!(openMatch && closeMatch)) {
    return null;
  }

  const openIndex = openMatch.index;
  const openTag = segment.slice(openIndex, openIndex + openMatch[0].length);
  const openEnd = openIndex + openTag.length;

  // Prefer the last closing tag to avoid early matches if nested content
  // includes a literal "</tool_call>" string.
  const closeIndex = findLastToolCallCloseIndex(masked);
  if (closeIndex === -1) {
    return null;
  }
  const closeGt = segment.indexOf(">", closeIndex);
  if (closeGt === -1) {
    return null;
  }

  return {
    outerOpenTag: openTag,
    inner: segment.slice(openEnd, closeIndex),
  };
}

function extractParameters(
  xml: string,
  options: Qwen3CoderParamTagOptions & {
    allowArrayOf?: (paramName: string) => boolean;
  }
): { args: Record<string, unknown>; truncated: boolean } {
  const args = Object.create(null) as Record<string, unknown>;
  let truncated = false;

  const lower = cdataMaskedLower(xml);
  let index = 0;
  while (true) {
    const lt = lower.indexOf("<", index);
    if (lt === -1) {
      break;
    }
    const parsed = parseQwen3CoderToolParserParamTagAt(xml, lower, lt, {
      ...options,
      allowEndOfString: true,
    });
    if (!parsed) {
      index = lt + 1;
      continue;
    }
    if (parsed.kind !== "skip" && parsed.truncated) {
      truncated = true;
    }

    if (parsed.kind === "match") {
      mergeParamValue(
        args,
        parsed.name,
        parsed.value,
        options.allowArrayOf?.(parsed.name) ?? true
      );
      index = parsed.end;
      continue;
    }

    if (parsed.kind === "skip") {
      index = parsed.end;
      continue;
    }

    index = (parsed.openEnd ?? lt) + 1;
  }

  return { args, truncated };
}

/**
 * Parses one call block. With `atEnd`, the block ends where the model output
 * ends, so a parameter the block ends inside of marks the call `truncated`.
 */
export function parseSingleFunctionCallXml(
  xml: string,
  fallbackToolName: string | null,
  tools: LanguageModelV4FunctionTool[],
  options?: { atEnd?: boolean }
): Qwen3CoderParsedCall | null {
  const openingTag = getOpeningTag(xml);
  const toolNameAttr = openingTag
    ? getAttributeValue(openingTag, "name")
    : null;
  const shorthandName = openingTag ? getShorthandValue(openingTag) : null;
  const toolNameCandidate =
    toolNameAttr ??
    shorthandName ??
    extractFirstTagText(xml, "name") ??
    extractFirstTagText(xml, "tool_name") ??
    fallbackToolName;
  const toolName = toolNameCandidate?.trim() ?? null;
  const callEndTagNameLower = toSupportedCallEndTagName(
    openingTag ? getOpenTagNameLower(openingTag) : null
  );

  if (!toolName || toolName.trim().length === 0) {
    return null;
  }

  const { args, truncated } = extractParameters(xml, {
    callEndTagNameLower,
    schemaParamNames: buildSchemaParamNameMap(toolName, tools),
    valueKindOf: createQwen3CoderParamValueKindOf(toolName, tools),
    allowArrayOf: createQwen3CoderParamAllowsArrayOf(toolName, tools),
  });
  return options?.atEnd === true && truncated
    ? { toolName, args, truncated: true, raw: xml }
    : { toolName, args };
}

export function findImplicitCallOpenIndices(lowerText: string): number[] {
  const indices: number[] = [];
  let index = 0;
  while (true) {
    const lt = lowerText.indexOf("<", index);
    if (lt === -1) {
      break;
    }

    const i = skipAsciiWhitespace(lowerText, lt + 1);
    if (i >= lowerText.length) {
      break;
    }
    if (lowerText[i] === "/") {
      index = lt + 1;
      continue;
    }

    const tagNames = ["call", "function", "tool", "invoke"] as const;
    for (const tagName of tagNames) {
      if (!lowerText.startsWith(tagName, i)) {
        continue;
      }
      const after = i + tagName.length;
      const boundary = lowerText[after] ?? "";
      if (boundary && !isTagBoundaryChar(boundary) && boundary !== "=") {
        continue;
      }
      indices.push(lt);
      break;
    }

    index = lt + 1;
  }
  return indices;
}

function splitImplicitCallBlocks(xml: string): string[] {
  const lower = cdataMaskedLower(xml);
  const starts = findImplicitCallOpenIndices(lower);
  if (starts.length === 0) {
    return [];
  }

  const blocks: string[] = [];
  for (let i = 0; i < starts.length; i += 1) {
    const start = starts[i] ?? 0;
    const end = starts[i + 1] ?? xml.length;
    blocks.push(xml.slice(start, end));
  }
  return blocks;
}

function getOpenTagNameLower(openTag: string): string | null {
  const lowerOpenTag = openTag.toLowerCase();
  const lt = lowerOpenTag.indexOf("<");
  if (lt === -1) {
    return null;
  }

  let i = skipAsciiWhitespace(lowerOpenTag, lt + 1);
  if (i >= lowerOpenTag.length || lowerOpenTag[i] === "/") {
    return null;
  }

  const start = i;
  while (i < lowerOpenTag.length) {
    const ch = lowerOpenTag[i] ?? "";
    if (isAsciiWhitespace(ch) || ch === ">" || ch === "/" || ch === "=") {
      break;
    }
    i += 1;
  }

  const tagName = lowerOpenTag.slice(start, i);
  return tagName.length > 0 ? tagName : null;
}

export function splitImplicitCallAndTail(
  callBlock: string,
  tools: LanguageModelV4FunctionTool[]
): {
  callContent: string;
  trailingText: string;
} {
  const openingTag = getOpeningTag(callBlock);
  const openingTagName = toSupportedCallEndTagName(
    openingTag ? getOpenTagNameLower(openingTag) : null
  );
  const openingToolName = openingTag
    ? (getAttributeValue(openingTag, "name") ?? getShorthandValue(openingTag))
    : null;
  const schemaParamNames = buildSchemaParamNameMap(openingToolName, tools);
  const lowerCallBlock = cdataMaskedLower(callBlock);
  let consumed = 0;

  if (openingTag) {
    consumed = openingTag.length;
    if (openingTagName) {
      const close = findClosingTagEnd(lowerCallBlock, consumed, openingTagName);
      if (close) {
        consumed = Math.max(consumed, close.end);
      }
    }
  }

  let index = 0;
  while (true) {
    const lt = lowerCallBlock.indexOf("<", index);
    if (lt === -1) {
      break;
    }

    const parsed = parseQwen3CoderToolParserParamTagAt(
      callBlock,
      lowerCallBlock,
      lt,
      {
        allowEndOfString: true,
        callEndTagNameLower: openingTagName,
        schemaParamNames,
      }
    );
    if (!parsed) {
      index = lt + 1;
      continue;
    }

    if (parsed.kind === "partial") {
      index = (parsed.openEnd ?? lt) + 1;
      continue;
    }

    consumed = Math.max(consumed, parsed.end);
    index = parsed.end;
  }

  const clamped = Math.max(0, Math.min(consumed, callBlock.length));
  return {
    callContent: callBlock.slice(0, clamped),
    trailingText: callBlock.slice(clamped),
  };
}

function parseQwen3CoderToolParserCallBlocks(
  blocks: string[],
  outerNameAttr: string | null,
  tools: LanguageModelV4FunctionTool[],
  lastBlockAtEnd = false
): Qwen3CoderParsedCall[] | null {
  const calls: Qwen3CoderParsedCall[] = [];
  for (const [index, block] of blocks.entries()) {
    const parsed = parseSingleFunctionCallXml(block, outerNameAttr, tools, {
      atEnd: lastBlockAtEnd && index === blocks.length - 1,
    });
    if (!parsed) {
      return null;
    }
    calls.push(parsed);
  }
  return calls;
}

function parseQwen3CoderToolParserClosedMatches(
  inner: string,
  outerNameAttr: string | null,
  tools: LanguageModelV4FunctionTool[],
  atEnd: boolean
): Qwen3CoderParsedCall[] | null | undefined {
  const callBlockMatches = matchAllOutsideCdata(inner, CALL_BLOCK_RE);
  if (callBlockMatches.length === 0) {
    return;
  }

  // Closed blocks, plus any valid unclosed calls before or between them.
  // Non-sensitive prose openers without a call name (e.g. bare `<function>`)
  // in the gap before a closed call are skipped instead of discarding the
  // subsequent closed calls, matching the stream parser.
  const closedCalls: Qwen3CoderParsedCall[] = [];
  let lastClosedEnd = 0;
  for (const match of callBlockMatches) {
    const callBlock = match.text;
    const startIndex = match.index;
    if (!callBlock || startIndex < 0) {
      continue;
    }
    const gapBlocks = splitImplicitCallBlocks(
      inner.slice(lastClosedEnd, startIndex)
    ).filter((block) => block.trim().length > 0);
    for (const gapBlock of gapBlocks) {
      if (toolCallTextHasPrototypeSensitiveKey(gapBlock)) {
        return null;
      }
      const parsedGap = parseSingleFunctionCallXml(gapBlock, null, tools);
      if (parsedGap) {
        closedCalls.push(parsedGap);
      }
    }
    const parsedClosed = parseSingleFunctionCallXml(
      callBlock,
      outerNameAttr,
      tools
    );
    if (!parsedClosed) {
      return null;
    }
    closedCalls.push(parsedClosed);
    lastClosedEnd = startIndex + callBlock.length;
  }

  const trailingInner = inner.slice(lastClosedEnd);
  if (trailingInner.trim().length === 0) {
    return closedCalls;
  }

  const trailingBlocks = splitImplicitCallBlocks(trailingInner).filter(
    (b) => b.trim().length > 0
  );
  if (trailingBlocks.length === 0) {
    return closedCalls;
  }

  const trailingCalls = parseQwen3CoderToolParserCallBlocks(
    trailingBlocks,
    outerNameAttr,
    tools,
    atEnd
  );
  if (!trailingCalls) {
    return closedCalls;
  }

  return closedCalls.concat(trailingCalls);
}

export { extractQwen3CoderToolNameFromMarkup } from "./param-tag-primitives";

const NESTED_TOOL_CALL_AFTER_CLOSE_RE =
  /(<\s*\/\s*(?:function|call|tool|invoke|parameter|param|argument|arg)\s*>\s*)<tool_call(?:\s[^>]*|>)/gi;

/**
 * Rewrites malformed call-open variants at the start of a `<tool_call>` body
 * and after any nested `<tool_call>` opener following a closed inner call or
 * parameter outside CDATA (e.g. consecutive `<tool_call>function=NAME>...</function>`
 * blocks missing `</tool_call>`). Nested boundaries are scanned before
 * normalizing the leading `<function>NAME</function>` variant so its closing
 * tag remains visible as a boundary.
 */
function normalizeToolCallInnerAndNestedOpenVariants(
  rawInner: string,
  tools: LanguageModelV4FunctionTool[]
): string {
  const masked = cdataMaskedLower(rawInner);
  NESTED_TOOL_CALL_AFTER_CLOSE_RE.lastIndex = 0;
  const matches: Array<{ nestedOpenStart: number; nestedOpenEnd: number }> = [];
  let match = NESTED_TOOL_CALL_AFTER_CLOSE_RE.exec(masked);
  while (match !== null) {
    const closeLen = match[1]?.length ?? 0;
    matches.push({
      nestedOpenStart: match.index + closeLen,
      nestedOpenEnd: match.index + match[0].length,
    });
    match = NESTED_TOOL_CALL_AFTER_CLOSE_RE.exec(masked);
  }
  if (matches.length === 0) {
    return normalizeToolCallInnerOpenVariants(rawInner, tools);
  }
  const chunks: string[] = [];
  let cursor = 0;
  let changed = false;
  for (let i = 0; i < matches.length; i += 1) {
    const current = matches[i];
    if (!current) {
      continue;
    }
    const segEnd = matches[i + 1]?.nestedOpenStart ?? rawInner.length;
    const tail = rawInner.slice(current.nestedOpenEnd, segEnd);
    const rewrittenTail = normalizeToolCallInnerOpenVariants(tail, tools);
    if (rewrittenTail !== tail) {
      chunks.push(
        rawInner.slice(cursor, current.nestedOpenStart),
        rewrittenTail
      );
      cursor = segEnd;
      changed = true;
    }
  }
  const withNested = changed
    ? [...chunks, rawInner.slice(cursor)].join("")
    : rawInner;
  return normalizeToolCallInnerOpenVariants(withNested, tools);
}

/**
 * Parses a `<tool_call>…</tool_call>` segment. With `atEnd`, the segment's
 * close tag was missing (added by the caller) and the model output ends
 * where the segment's content does, so the last call can be `truncated`.
 */
export function parseQwen3CoderToolParserToolCallSegment(
  segment: string,
  tools: LanguageModelV4FunctionTool[],
  options?: { atEnd?: boolean }
): Qwen3CoderParsedCall[] | null {
  const atEnd = options?.atEnd === true;
  const extracted = extractToolCallInnerXml(segment);
  if (!extracted) {
    return null;
  }

  const { outerOpenTag } = extracted;
  const inner = normalizeToolCallInnerAndNestedOpenVariants(
    extracted.inner,
    tools
  );
  const outerNameAttr = getAttributeValue(outerOpenTag, "name");

  const closedCalls = parseQwen3CoderToolParserClosedMatches(
    inner,
    outerNameAttr,
    tools,
    atEnd
  );
  if (closedCalls) {
    return closedCalls;
  }
  if (closedCalls === null) {
    return null;
  }

  // Some models omit the closing </function> and go straight to </tool_call>.
  // When that happens, CALL_BLOCK_RE matches nothing; fall back to splitting
  // by call-opening tags (<function=...>, etc.) and treating the next opening
  // tag or end-of-container as an implicit terminator.
  const implicitBlocks = splitImplicitCallBlocks(inner).filter(
    (b) => b.trim().length > 0
  );
  if (implicitBlocks.length > 0) {
    return parseQwen3CoderToolParserCallBlocks(
      implicitBlocks,
      outerNameAttr,
      tools,
      atEnd
    );
  }

  const single =
    parseSingleFunctionCallXml(inner, outerNameAttr, tools, { atEnd }) ??
    parseSingleFunctionCallXml(segment, outerNameAttr, tools);
  if (!single) {
    return null;
  }
  return [single];
}
