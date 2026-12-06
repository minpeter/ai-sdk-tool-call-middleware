import type { LanguageModelV4FunctionTool } from "@ai-sdk/provider";
import { extractToolNames } from "../../utils/primitives/protocol-utils";
import { tryRepairXmlSelfClosingRootWithBody } from "../../utils/xml/xml-root-repair";
import { findLinePrefixedToolCalls } from "./line-prefixed-tool-call";
import { getTopLevelStrictStringPropertyNames } from "./schema-introspection";
import { consumeWhitespace, nextTagToken } from "./xml-tag-token-scanner";

export interface FoundXmlToolCall {
  content: string;
  endIndex: number;
  segment: string;
  startIndex: number;
  toolName: string;
  /** Set when the text ends before the call's closing tag. */
  unclosed?: boolean;
}

function isExactSelfClosingToolTag(
  text: string,
  start: number,
  end: number,
  toolName: string
): boolean {
  let pos = consumeWhitespace(text, start + 1);
  if (!text.startsWith(toolName, pos)) {
    return false;
  }
  pos = consumeWhitespace(text, pos + toolName.length);
  return pos + 2 === end && text[pos] === "/" && text[pos + 1] === ">";
}

interface OpenToolFrame {
  contentStart: number;
  isTopCandidate: boolean;
  start: number;
}

function appendOpenToolToken(params: {
  nestedClosed: FoundXmlToolCall[];
  openStack: OpenToolFrame[];
  startTag: string;
  text: string;
  tok: { nextPos: number; selfClosing: boolean; start: number };
  toolCalls: FoundXmlToolCall[];
  toolName: string;
}): void {
  const { nestedClosed, openStack, startTag, text, tok, toolCalls, toolName } =
    params;
  if (tok.selfClosing) {
    if (!isExactSelfClosingToolTag(text, tok.start, tok.nextPos, toolName)) {
      return;
    }
    const call: FoundXmlToolCall = {
      toolName,
      startIndex: tok.start,
      endIndex: tok.nextPos,
      content: "",
      segment: text.slice(tok.start, tok.nextPos),
    };
    (openStack.length === 0 ? toolCalls : nestedClosed).push(call);
    return;
  }
  const isTopCandidate = text.slice(tok.start, tok.nextPos) === startTag;
  if (openStack.length > 0 || isTopCandidate) {
    openStack.push({
      start: tok.start,
      contentStart: tok.nextPos,
      isTopCandidate,
    });
  }
}

function appendUnclosedTrailingCandidate(
  toolCalls: FoundXmlToolCall[],
  nestedClosed: FoundXmlToolCall[],
  openStack: OpenToolFrame[],
  text: string,
  toolName: string
): void {
  if (openStack.length === 0) {
    return;
  }
  toolCalls.push(...nestedClosed);
  for (let i = openStack.length - 1; i >= 0; i -= 1) {
    const frame = openStack[i];
    if (frame?.isTopCandidate) {
      toolCalls.push({
        toolName,
        startIndex: frame.start,
        endIndex: text.length,
        content: text.slice(frame.contentStart),
        segment: text.slice(frame.start),
        unclosed: true,
      });
      return;
    }
  }
}

type TagToken = ReturnType<typeof nextTagToken>;

function recordStringPropTag(
  tok: Exclude<TagToken, { kind: "eof" } | { kind: "special" }>,
  stacks: Map<string, number[]>,
  matchedCloseEnd: Map<number, number>
): void {
  if (tok.kind === "open" && !tok.selfClosing) {
    let stack = stacks.get(tok.name);
    if (!stack) {
      stack = [];
      stacks.set(tok.name, stack);
    }
    stack.push(tok.start);
    return;
  }
  if (tok.kind === "close") {
    const openStart = stacks.get(tok.name)?.pop();
    if (openStart !== undefined) {
      matchedCloseEnd.set(openStart, tok.nextPos);
    }
  }
}

function buildMatchedStringPropEnds(
  text: string,
  toolName: string,
  stringProps: ReadonlySet<string>
): { lastToolCloseStart: number; matchedCloseEnd: Map<number, number> } {
  const stacks = new Map<string, number[]>();
  const matchedCloseEnd = new Map<number, number>();
  let lastToolCloseStart = -1;
  let pos = 0;

  while (pos < text.length) {
    const tok = nextTagToken(text, pos);
    if (tok.kind === "eof") {
      break;
    }
    pos = tok.nextPos;
    if (tok.kind === "special") {
      continue;
    }
    if (tok.kind === "close" && tok.name === toolName) {
      lastToolCloseStart = tok.start;
    }
    if (stringProps.has(tok.name)) {
      recordStringPropTag(tok, stacks, matchedCloseEnd);
    }
  }

  return { lastToolCloseStart, matchedCloseEnd };
}

function getShieldedStringPropEnd(
  propIndex: {
    lastToolCloseStart: number;
    matchedCloseEnd: Map<number, number>;
  } | null,
  stringProps: ReadonlySet<string> | null | undefined,
  openDepth: number,
  tok: TagToken
): number | undefined {
  if (
    !(
      propIndex &&
      openDepth === 1 &&
      tok.kind === "open" &&
      !tok.selfClosing &&
      stringProps?.has(tok.name)
    )
  ) {
    return undefined;
  }
  const propCloseEnd = propIndex.matchedCloseEnd.get(tok.start);
  return propCloseEnd !== undefined &&
    propCloseEnd <= propIndex.lastToolCloseStart
    ? propCloseEnd
    : undefined;
}

function handleCloseToolToken(options: {
  nestedClosed: FoundXmlToolCall[];
  openStack: OpenToolFrame[];
  text: string;
  tok: { nextPos: number; start: number };
  toolCalls: FoundXmlToolCall[];
  toolName: string;
}): FoundXmlToolCall[] {
  const opened = options.openStack.pop();
  if (!opened) {
    return options.nestedClosed;
  }
  const closedCall: FoundXmlToolCall = {
    toolName: options.toolName,
    startIndex: opened.start,
    endIndex: options.tok.nextPos,
    content: options.text.slice(opened.contentStart, options.tok.start),
    segment: options.text.slice(opened.start, options.tok.nextPos),
  };
  if (options.openStack.length === 0) {
    options.toolCalls.push(closedCall);
    return [];
  }
  if (opened.isTopCandidate) {
    options.nestedClosed.push(closedCall);
  }
  return options.nestedClosed;
}

/**
 * Single-pass O(N) CDATA/comment-aware scanner for one tool name.
 * Tracks open-tag depth via a stack so repeated unterminated `<toolName>`
 * openers never trigger quadratic rescanning, tool-shaped XML inside
 * `<![CDATA[...]]>` or `<!--...-->` is ignored, and balanced top-level
 * string-property elements (`<body>...</body>`) shield literal `</toolName>`
 * text when a later `</toolName>` closes the outer call.
 */
function findToolCallsForName(
  text: string,
  toolName: string,
  stringProps?: ReadonlySet<string> | null
): FoundXmlToolCall[] {
  const toolCalls: FoundXmlToolCall[] = [];
  const startTag = `<${toolName}>`;
  const openStack: OpenToolFrame[] = [];
  let nestedClosed: FoundXmlToolCall[] = [];
  const propIndex =
    stringProps && stringProps.size > 0 && text.includes(`/${toolName}`)
      ? buildMatchedStringPropEnds(text, toolName, stringProps)
      : null;
  let pos = 0;

  while (pos < text.length) {
    const tok = nextTagToken(text, pos);
    if (tok.kind === "eof") {
      break;
    }
    pos = tok.nextPos;

    const shieldedEnd = getShieldedStringPropEnd(
      propIndex,
      stringProps,
      openStack.length,
      tok
    );
    if (shieldedEnd !== undefined) {
      pos = shieldedEnd;
      continue;
    }

    if (tok.kind === "open" && tok.name === toolName) {
      appendOpenToolToken({
        nestedClosed,
        openStack,
        startTag,
        text,
        tok,
        toolCalls,
        toolName,
      });
      continue;
    }

    if (tok.kind === "close" && tok.name === toolName && openStack.length > 0) {
      nestedClosed = handleCloseToolToken({
        nestedClosed,
        openStack,
        text,
        tok,
        toolCalls,
        toolName,
      });
    }
  }

  appendUnclosedTrailingCandidate(
    toolCalls,
    nestedClosed,
    openStack,
    text,
    toolName
  );
  return toolCalls;
}

/**
 * Keeps a call cut off by the end of the text only when no other call
 * starts inside it: it runs to the end, so it must be the last call, and it
 * cannot start inside a complete one.
 */
function keepUnclosedCallsOnlyAtEnd(
  sorted: FoundXmlToolCall[]
): FoundXmlToolCall[] {
  return sorted.filter((call, index) => {
    if (!call.unclosed) {
      return true;
    }
    const isLast = index === sorted.length - 1;
    return (
      isLast &&
      sorted.every(
        (other) =>
          other === call ||
          other.endIndex <= call.startIndex ||
          other.startIndex >= call.endIndex
      )
    );
  });
}

export function buildToolStringPropsMap(
  tools: LanguageModelV4FunctionTool[]
): Map<string, Set<string>> {
  const map = new Map<string, Set<string>>();
  for (const tool of tools) {
    const props = getTopLevelStrictStringPropertyNames(
      tool.inputSchema,
      tool.name
    );
    if (props && props.size > 0) {
      map.set(tool.name, props);
    }
  }
  return map;
}

export function findToolCalls(
  text: string,
  toolNames: string[],
  stringPropsByTool?: ReadonlyMap<string, ReadonlySet<string>>
): FoundXmlToolCall[] {
  const toolCalls: FoundXmlToolCall[] = [];

  for (const toolName of toolNames) {
    const calls = findToolCallsForName(
      text,
      toolName,
      stringPropsByTool?.get(toolName)
    );
    toolCalls.push(...calls);
  }

  return keepUnclosedCallsOnlyAtEnd(
    toolCalls.sort((a, b) => a.startIndex - b.startIndex)
  );
}

function isOpenTagPrefix(suffix: string, toolName: string): boolean {
  return `${toolName}>`.startsWith(suffix);
}

function consumeToolNamePrefix(
  text: string,
  index: number,
  toolName: string
): { index: number; done: boolean; valid: boolean } {
  let i = index;
  let nameIndex = 0;

  while (i < text.length && nameIndex < toolName.length) {
    if (text.charAt(i) !== toolName.charAt(nameIndex)) {
      return { index: i, done: false, valid: false };
    }
    i += 1;
    nameIndex += 1;
  }

  return { index: i, done: nameIndex === toolName.length, valid: true };
}

function isSelfClosingSuffixRemainder(text: string, index: number): boolean {
  if (text.charAt(index) !== "/") {
    return false;
  }
  if (index + 1 >= text.length) {
    return true;
  }
  return index + 1 === text.length - 1 && text.charAt(index + 1) === ">";
}

function isSelfClosingTagPrefix(suffix: string, toolName: string): boolean {
  let i = consumeWhitespace(suffix, 0);
  if (i >= suffix.length) {
    return true;
  }

  const nameRemainder = suffix.slice(i);
  if (toolName.startsWith(nameRemainder)) {
    return true;
  }

  const nameResult = consumeToolNamePrefix(suffix, i, toolName);
  if (!nameResult.valid) {
    return false;
  }

  i = nameResult.index;
  if (i >= suffix.length) {
    return true;
  }
  if (!nameResult.done) {
    return false;
  }

  i = consumeWhitespace(suffix, i);
  if (i >= suffix.length) {
    return true;
  }

  return isSelfClosingSuffixRemainder(suffix, i);
}

export function findPotentialToolTagStart(
  buffer: string,
  toolNames: string[]
): number {
  if (toolNames.length === 0 || buffer.length === 0) {
    return -1;
  }

  const lastGt = buffer.lastIndexOf(">");
  const offset = lastGt === -1 ? 0 : lastGt + 1;
  const trailing = buffer.slice(offset);

  for (let i = trailing.length - 1; i >= 0; i -= 1) {
    if (trailing.charAt(i) !== "<") {
      continue;
    }
    const suffix = trailing.slice(i + 1);
    for (const name of toolNames) {
      if (
        isOpenTagPrefix(suffix, name) ||
        isSelfClosingTagPrefix(suffix, name)
      ) {
        return offset + i;
      }
    }
  }

  return -1;
}

export function findToolCallsWithFallbacks(
  text: string,
  tools: LanguageModelV4FunctionTool[]
): { parseText: string; toolCalls: ReturnType<typeof findToolCalls> } {
  let parseText = text;
  const toolNames = extractToolNames(tools);
  const stringPropsByTool = buildToolStringPropsMap(tools);
  let toolCalls = findToolCalls(parseText, toolNames, stringPropsByTool);
  const linePrefixedCalls = findLinePrefixedToolCalls(parseText, tools);

  if (linePrefixedCalls.length > 0) {
    // A call cut off by the end of the text runs to the end; it only fills
    // what complete calls leave free.
    const candidates: FoundXmlToolCall[] = [...toolCalls, ...linePrefixedCalls];
    candidates.sort(
      (left, right) =>
        Number(Boolean(left.unclosed)) - Number(Boolean(right.unclosed)) ||
        left.startIndex - right.startIndex ||
        right.endIndex - left.endIndex
    );
    toolCalls = [];
    for (const candidate of candidates) {
      if (
        toolCalls.every(
          (selected) =>
            candidate.endIndex <= selected.startIndex ||
            candidate.startIndex >= selected.endIndex
        )
      ) {
        toolCalls.push(candidate);
      }
    }
    toolCalls.sort((left, right) => left.startIndex - right.startIndex);
  }

  if (toolCalls.every((call) => call.unclosed)) {
    const repaired = tryRepairXmlSelfClosingRootWithBody(parseText, toolNames);
    if (repaired) {
      const repairedCalls = findToolCalls(
        repaired,
        toolNames,
        stringPropsByTool
      );
      if (repairedCalls.some((call) => !call.unclosed)) {
        parseText = repaired;
        toolCalls = repairedCalls;
      }
    }
  }

  return { parseText, toolCalls };
}
