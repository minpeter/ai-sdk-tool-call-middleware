import type { LanguageModelV4FunctionTool } from "@ai-sdk/provider";
import {
  consumeMarkdownCodeText,
  createMarkdownCodeContext,
  markdownCodeContextSuppressesToolCall,
} from "../../utils/streaming/markdown-code-context";
import { parseGlm5AnchoredBareToolCall } from "./bare-tool-call";
import type {
  Glm5CallSnapshot,
  ResolvedGlm5ProtocolOptions,
} from "./call-parsing";
import {
  hasExplicitlyClosedGlm5TaggedBody,
  parseGlm5CallBody,
} from "./call-parsing";
import { classifyGlm5CloseCandidate } from "./call-types";
import {
  endsWithGlm5ArgKeyClose,
  endsWithGlm5ArgValueClose,
} from "./tag-scanning";
import { parseUnclosedGlm5CallBody } from "./unclosed-call";

export interface Glm5TagMatch {
  end: number;
  raw: string;
  start: number;
}

export interface ClosedGlm5CallSelection {
  close: Glm5TagMatch;
  parsed: Glm5CallSnapshot | null;
  rejected: boolean;
}

const TOOL_CALL_OPEN_RE = /<\s*tool_call\s*>/gi;
const SELECT_STRUCTURAL_TAG_RE = /<\s*(\/?)\s*(arg_value|tool_call)\s*>/gi;
const MAX_GLM5_TOOL_CALL_CLOSE_CANDIDATES = 256;

function findTag(
  text: string,
  from: number,
  pattern: RegExp
): Glm5TagMatch | null {
  pattern.lastIndex = from;
  const match = pattern.exec(text);
  if (!match) {
    return null;
  }
  const start = match.index;
  return {
    end: start + match[0].length,
    raw: match[0],
    start,
  };
}

export function findGlm5ToolCallOpen(
  text: string,
  from: number
): Glm5TagMatch | null {
  return findTag(text, from, TOOL_CALL_OPEN_RE);
}

interface Glm5CloseCandidate {
  close: Glm5TagMatch;
  parsed: Glm5CallSnapshot | null;
}

interface Glm5ParsedCloseCandidate {
  close: Glm5TagMatch;
  parsed: Glm5CallSnapshot;
}

interface CloseSelectionScanState {
  argKeyClose: Glm5ParsedCloseCandidate | null;
  argValueDepth: number;
  candidateCount: number;
  first: Glm5CloseCandidate | null;
  last: Glm5CloseCandidate | null;
  nestedToolCallOutsideArgValue: boolean;
  nestedToolCallSeen: boolean;
  recoverable: Glm5ParsedCloseCandidate | null;
}

function consumeArgValueSelectionTag(
  state: CloseSelectionScanState,
  closing: boolean
): void {
  if (!closing) {
    state.argValueDepth += 1;
    return;
  }
  state.argValueDepth = Math.max(0, state.argValueDepth - 1);
  if (state.argValueDepth === 0 && !state.nestedToolCallOutsideArgValue) {
    state.argKeyClose = null;
    state.first = null;
    state.last = null;
    state.nestedToolCallSeen = false;
    state.recoverable = null;
  }
}

function consumeToolCallOpenTag(
  state: CloseSelectionScanState
): ClosedGlm5CallSelection | null {
  if (state.argKeyClose) {
    return { ...state.argKeyClose, rejected: false };
  }
  if (state.first && state.argValueDepth === 0) {
    return { ...state.first, rejected: false };
  }
  if (state.argValueDepth === 0) {
    state.nestedToolCallOutsideArgValue = true;
  }
  state.nestedToolCallSeen = true;
  return null;
}

function consumeToolCallCloseCandidate(
  state: CloseSelectionScanState,
  close: Glm5TagMatch,
  options: {
    open: Glm5TagMatch;
    protocolOptions: ResolvedGlm5ProtocolOptions;
    text: string;
    tools: LanguageModelV4FunctionTool[];
  }
): ClosedGlm5CallSelection | null {
  state.argKeyClose = null;
  state.candidateCount += 1;
  if (state.candidateCount > MAX_GLM5_TOOL_CALL_CLOSE_CANDIDATES) {
    return { close, parsed: null, rejected: true };
  }
  const body = options.text.slice(options.open.end, close.start);
  const parsed = parseGlm5CallBody({
    body,
    complete: true,
    protocolOptions: options.protocolOptions,
    tools: options.tools,
  });
  state.first ??= { close, parsed };
  state.last = { close, parsed };
  if (!parsed && hasExplicitlyClosedGlm5TaggedBody(body)) {
    return { close, parsed: null, rejected: false };
  }
  if (!parsed) {
    return null;
  }
  const kind = classifyGlm5CloseCandidate(
    parsed,
    endsWithGlm5ArgKeyClose(body),
    endsWithGlm5ArgValueClose(body)
  );
  if (kind === "final") {
    return { close, parsed, rejected: false };
  }
  if (kind === "arg-key-close") {
    state.argKeyClose = { close, parsed };
  }
  state.recoverable ??= { close, parsed };
  return null;
}

export function hasUnclosedGlm5NestedToolCall(
  text: string,
  from: number
): boolean {
  const tagRe = new RegExp(SELECT_STRUCTURAL_TAG_RE.source, "gi");
  tagRe.lastIndex = from;
  let argValueDepth = 0;
  let nestedToolCallOutsideArgValue = false;
  let nestedToolCallSeen = false;
  for (let match = tagRe.exec(text); match !== null; match = tagRe.exec(text)) {
    const closing = match[1] === "/";
    const name = match[2]?.toLowerCase();
    if (name === "arg_value") {
      if (closing) {
        argValueDepth = Math.max(0, argValueDepth - 1);
        if (argValueDepth === 0 && !nestedToolCallOutsideArgValue) {
          nestedToolCallSeen = false;
        }
      } else {
        argValueDepth += 1;
      }
    } else if (!closing) {
      if (argValueDepth === 0) {
        nestedToolCallOutsideArgValue = true;
      }
      nestedToolCallSeen = true;
    }
  }
  return nestedToolCallSeen;
}

export function selectClosedGlm5Call(options: {
  open: Glm5TagMatch;
  protocolOptions: ResolvedGlm5ProtocolOptions;
  text: string;
  tools: LanguageModelV4FunctionTool[];
}): ClosedGlm5CallSelection | null {
  const state: CloseSelectionScanState = {
    argKeyClose: null,
    argValueDepth: 0,
    candidateCount: 0,
    first: null,
    last: null,
    nestedToolCallOutsideArgValue: false,
    nestedToolCallSeen: false,
    recoverable: null,
  };
  const tagRe = new RegExp(SELECT_STRUCTURAL_TAG_RE.source, "gi");
  tagRe.lastIndex = options.open.end;

  for (
    let match = tagRe.exec(options.text);
    match !== null;
    match = tagRe.exec(options.text)
  ) {
    const closing = match[1] === "/";
    const name = match[2]?.toLowerCase();
    if (name === "arg_value") {
      consumeArgValueSelectionTag(state, closing);
      continue;
    }
    if (!closing) {
      const decided = consumeToolCallOpenTag(state);
      if (decided) {
        return decided;
      }
      continue;
    }
    const close: Glm5TagMatch = {
      end: match.index + match[0].length,
      raw: match[0],
      start: match.index,
    };
    const decided = consumeToolCallCloseCandidate(state, close, options);
    if (decided) {
      return decided;
    }
  }

  if (state.nestedToolCallSeen && state.last) {
    return { close: state.last.close, parsed: null, rejected: true };
  }
  const selected = state.argKeyClose ?? state.recoverable ?? state.first;
  return selected ? { ...selected, rejected: false } : null;
}

// biome-ignore lint/complexity/noExcessiveCognitiveComplexity: Extraction mirrors parser recovery, Markdown non-execution, and resynchronization branches explicitly.
export function extractGlm5ToolCallSegments(options: {
  protocolOptions: ResolvedGlm5ProtocolOptions;
  text: string;
  tools: LanguageModelV4FunctionTool[];
}): string[] {
  const segments: string[] = [];
  const markdownContext = createMarkdownCodeContext();
  let cursor = 0;
  while (cursor < options.text.length) {
    const open = findGlm5ToolCallOpen(options.text, cursor);
    if (!open) {
      break;
    }
    consumeMarkdownCodeText(
      markdownContext,
      options.text.slice(cursor, open.start)
    );
    const insideMarkdownCode =
      markdownCodeContextSuppressesToolCall(markdownContext);
    const selected = selectClosedGlm5Call({
      open,
      protocolOptions: options.protocolOptions,
      text: options.text,
      tools: options.tools,
    });
    if (insideMarkdownCode) {
      const rawEnd = selected?.close.end ?? options.text.length;
      consumeMarkdownCodeText(
        markdownContext,
        options.text.slice(open.start, rawEnd)
      );
      cursor = rawEnd;
      continue;
    }
    if (selected?.rejected) {
      break;
    }
    if (!selected) {
      const nestedOpen = hasUnclosedGlm5NestedToolCall(options.text, open.end);
      if (options.protocolOptions.recoverIncompleteToolCalls && !nestedOpen) {
        const raw = options.text.slice(open.start);
        const unclosed = parseUnclosedGlm5CallBody({
          body: options.text.slice(open.end),
          protocolOptions: options.protocolOptions,
          tools: options.tools,
        });
        if (unclosed.kind === "call") {
          segments.push(raw);
        }
      }
      break;
    }
    if (
      selected.parsed ||
      (options.protocolOptions.surfaceUndeclaredToolCalls &&
        parseGlm5CallBody({
          allowUndeclaredTool: true,
          body: options.text.slice(open.end, selected.close.start),
          complete: true,
          protocolOptions: options.protocolOptions,
          tools: options.tools,
        }))
    ) {
      segments.push(options.text.slice(open.start, selected.close.end));
    }
    cursor = selected.close.end;
  }
  if (segments.length > 0) {
    return segments;
  }
  return parseGlm5AnchoredBareToolCall({
    text: options.text,
    tools: options.tools,
  })
    ? [options.text.trim()]
    : [];
}
