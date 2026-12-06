import { escapeRegExp } from "../../../shared/regex";

export interface DeferredToolCallEnd {
  endIdx: number;
  endPos: number;
}

export interface ScanRegionOffsetBase {
  bufferStart: number;
  prevCarryDroppedLength: number;
  prevCarryLength: number;
}

export type ToolCallEndMatch =
  | { deferred?: false; index: number; length: number }
  | { deferred: true; endIdx: number; endPos: number };

/** The part of the streaming tool-call state the closing-tag scan keeps. */
export interface ToolCallEndScanState {
  /**
   * Suffix of the accumulated content that could still grow into the closing
   * tag or a CDATA marker. Only `scanCarry + newChunk` needs to be scanned per
   * chunk; everything before it is decided.
   */
  scanCarry: string;
  /**
   * Number of redundant whitespace characters collapsed out of `scanCarry` so
   * prefixes like `<    ` or `</toolName    ` stay O(1) length while keeping
   * original buffer offset accounting exact.
   */
  scanCarryDroppedLength: number;
  /** True after a string prop that deferred `</toolName>` closed and awaits outer `</toolName>`. */
  scanDeferredAwaitingClose?: boolean;
  /** Sibling element depth while awaiting the outer `</toolName>` after a deferred close. */
  scanDeferredChildDepth?: number;
  /** First `</toolName>` deferred while inside an open string property. */
  scanDeferredEnd?: DeferredToolCallEnd | null;
  /**
   * Elements named like the tool opened inside the call and not yet closed
   * (array items wrapped in `<edit>` inside tool `edit`): their closing tags
   * do not end the call, as in the generate path.
   */
  scanDepth: number;
  /**
   * When scanning inside the attribute tail of a nested opening tag
   * (`<toolName ...` or `<stringProp ...`), tracks the last non-whitespace
   * character seen so far (or `""` if none yet) without retaining the whole
   * attribute text in `scanCarry`. `null` when not inside an open-tag tail.
   */
  scanOpenTagTailLastNonWs: string | null;
  /** Property name when the open-tag tail belongs to a string property tag, or `null` for `toolName`. */
  scanOpenTagTailPropName?: string | null;
  /**
   * The terminator of the construct the scan stopped inside, whose text is
   * skipped: `]]>` for a CDATA section, `>` for a comment, declaration or
   * processing instruction (`<!…>`, `<?…>`), as in the generate path.
   */
  scanSkipUntil: string | null;
  /** Nesting depth of the currently open top-level string property element. */
  scanStringPropDepth?: number;
  /** Name of the currently open top-level string property element, if any. */
  scanStringPropName?: string | null;
  /** Balanced `<toolName>...</toolName>` depth opened inside the active string prop before any deferred close. */
  scanStringPropToolDepth?: number;
}

export type TagScanStep =
  | { kind: "deferred-end" }
  | { kind: "end"; length: number }
  | { kind: "next"; pos: number }
  | { kind: "carry" };

export const END_TAG_WS_RE = /\s/;
export const SELF_CLOSING_END_RE = /\/\s*>$/;
export const DEFERRED_CHILD_TAIL_SENTINEL = "\0deferred-child";
export const STRING_PROP_TOOL_TAIL_SENTINEL = "\0prop-tool";

const DEFERRED_SIBLING_OPEN_RE = /<\s*[A-Za-z_][\w.:-]*(?:[\s/][^<>]*)?>/y;
const DEFERRED_SIBLING_CLOSE_RE = /<\s*\/\s*[A-Za-z_][\w.:-]*\s*>/y;
const DEFERRED_SIBLING_PREFIX_RE =
  /^<\s*(?:\/\s*)?(?:[A-Za-z_][\w.:-]*(?:[\s/][^<>]*)?)?$/;

const endTagPatternCache = new Map<string, RegExp>();
const openTagPatternCache = new Map<string, RegExp>();

/** Sticky `</\s*toolName\s*>`, matched at a known `<` position. */
export function getEndTagPattern(toolName: string): RegExp {
  let pattern = endTagPatternCache.get(toolName);
  if (!pattern) {
    pattern = new RegExp(`</\\s*${escapeRegExp(toolName)}\\s*>`, "y");
    endTagPatternCache.set(toolName, pattern);
  }
  return pattern;
}

/** Sticky `<\s*toolName ...>` (not self-closing is checked by the caller). */
export function getOpenTagPattern(toolName: string): RegExp {
  let pattern = openTagPatternCache.get(toolName);
  if (!pattern) {
    pattern = new RegExp(
      `<\\s*${escapeRegExp(toolName)}(?=[\\s/>])[^<>]*>`,
      "y"
    );
    openTagPatternCache.set(toolName, pattern);
  }
  return pattern;
}

/**
 * True when `suffix` (which starts with `<`) could still grow into
 * `</\s*toolName\s*>` with future chunks.
 */
export function couldBeEndTagPrefix(suffix: string, toolName: string): boolean {
  let i = 1;
  if (i >= suffix.length) {
    return true;
  }
  if (suffix[i] !== "/") {
    return false;
  }
  i += 1;
  while (i < suffix.length && END_TAG_WS_RE.test(suffix[i])) {
    i += 1;
  }
  let j = 0;
  while (
    i < suffix.length &&
    j < toolName.length &&
    suffix[i] === toolName[j]
  ) {
    i += 1;
    j += 1;
  }
  if (i >= suffix.length) {
    return true;
  }
  if (j < toolName.length) {
    return false;
  }
  while (i < suffix.length && END_TAG_WS_RE.test(suffix[i])) {
    i += 1;
  }
  return i >= suffix.length;
}

/**
 * Classifies `suffix` (which starts with `<`) as a partial opening tag of
 * `toolName`.
 */
export function classifyOpenTagPrefix(
  suffix: string,
  toolName: string
): { kind: "prefix" } | { kind: "tail"; lastNonWs: string } | null {
  let i = 1;
  while (i < suffix.length && END_TAG_WS_RE.test(suffix[i])) {
    i += 1;
  }
  let j = 0;
  while (
    i < suffix.length &&
    j < toolName.length &&
    suffix[i] === toolName[j]
  ) {
    i += 1;
    j += 1;
  }
  if (i >= suffix.length) {
    return { kind: "prefix" };
  }
  if (j < toolName.length) {
    return null;
  }
  const rest = suffix.slice(i);
  if (
    !(END_TAG_WS_RE.test(rest[0]) || rest[0] === "/") ||
    rest.includes("<") ||
    rest.includes(">")
  ) {
    return null;
  }
  let lastNonWs = "";
  for (let k = rest.length - 1; k >= 0; k -= 1) {
    if (!END_TAG_WS_RE.test(rest[k])) {
      lastNonWs = rest[k];
      break;
    }
  }
  return { kind: "tail", lastNonWs };
}

function toAbsoluteDeferredEnd(
  lt: number,
  length: number,
  offsetBase: ScanRegionOffsetBase | undefined
): DeferredToolCallEnd {
  if (!offsetBase) {
    return { endIdx: lt, endPos: lt + length };
  }
  const endIdx =
    lt === 0
      ? offsetBase.bufferStart -
        offsetBase.prevCarryLength -
        offsetBase.prevCarryDroppedLength
      : offsetBase.bufferStart + (lt - offsetBase.prevCarryLength);
  const endPos =
    offsetBase.bufferStart + (lt + length - offsetBase.prevCarryLength);
  return { endIdx, endPos };
}

function matchOpenTagPrefixStep(
  suffix: string,
  tagName: string,
  tailPropName: string,
  regionLength: number,
  state: ToolCallEndScanState
): TagScanStep | null {
  const prefix = classifyOpenTagPrefix(suffix, tagName);
  if (prefix?.kind === "prefix") {
    return { kind: "carry" };
  }
  if (prefix?.kind === "tail") {
    state.scanOpenTagTailLastNonWs = prefix.lastNonWs;
    state.scanOpenTagTailPropName = tailPropName;
    return { kind: "next", pos: regionLength };
  }
  return null;
}

function handleStringPropTagMatch(
  region: string,
  lt: number,
  toolName: string,
  propName: string,
  state: ToolCallEndScanState,
  offsetBase?: ScanRegionOffsetBase
): TagScanStep | null {
  const propEnd = getEndTagPattern(propName);
  propEnd.lastIndex = lt;
  const closeProp = propEnd.exec(region);
  if (closeProp) {
    const nextDepth = (state.scanStringPropDepth ?? 1) - 1;
    state.scanStringPropDepth = nextDepth;
    if (nextDepth <= 0) {
      state.scanStringPropName = null;
      state.scanStringPropDepth = 0;
      state.scanStringPropToolDepth = 0;
      if (state.scanDeferredEnd != null) {
        state.scanDeferredAwaitingClose = true;
        state.scanDeferredChildDepth = 0;
      }
    }
    return { kind: "next", pos: lt + closeProp[0].length };
  }
  const propOpen = getOpenTagPattern(propName);
  propOpen.lastIndex = lt;
  const openProp = propOpen.exec(region);
  if (openProp) {
    if (!SELF_CLOSING_END_RE.test(openProp[0])) {
      state.scanStringPropDepth = (state.scanStringPropDepth ?? 1) + 1;
    }
    return { kind: "next", pos: lt + openProp[0].length };
  }
  return handleToolTagInsideStringProp(region, lt, toolName, state, offsetBase);
}

function handleToolTagInsideStringProp(
  region: string,
  lt: number,
  toolName: string,
  state: ToolCallEndScanState,
  offsetBase?: ScanRegionOffsetBase
): TagScanStep | null {
  const toolOpen = getOpenTagPattern(toolName);
  toolOpen.lastIndex = lt;
  const openTool = toolOpen.exec(region);
  if (openTool) {
    if (!SELF_CLOSING_END_RE.test(openTool[0])) {
      if (state.scanDeferredEnd != null) {
        return { kind: "deferred-end" };
      }
      state.scanStringPropToolDepth = (state.scanStringPropToolDepth ?? 0) + 1;
    }
    return { kind: "next", pos: lt + openTool[0].length };
  }
  const toolEnd = getEndTagPattern(toolName);
  toolEnd.lastIndex = lt;
  const closeTool = toolEnd.exec(region);
  if (!closeTool) {
    return null;
  }
  if ((state.scanStringPropToolDepth ?? 0) > 0) {
    state.scanStringPropToolDepth = (state.scanStringPropToolDepth ?? 1) - 1;
  } else if (state.scanDeferredEnd == null) {
    state.scanDeferredEnd = toAbsoluteDeferredEnd(
      lt,
      closeTool[0].length,
      offsetBase
    );
  }
  return { kind: "next", pos: lt + closeTool[0].length };
}

export function scanInsideStringPropAt(
  region: string,
  lt: number,
  toolName: string,
  propName: string,
  state: ToolCallEndScanState,
  offsetBase?: ScanRegionOffsetBase
): TagScanStep {
  const matched = handleStringPropTagMatch(
    region,
    lt,
    toolName,
    propName,
    state,
    offsetBase
  );
  if (matched) {
    return matched;
  }
  const suffix = region.slice(lt);
  if (
    couldBeEndTagPrefix(suffix, propName) ||
    couldBeEndTagPrefix(suffix, toolName)
  ) {
    return { kind: "carry" };
  }
  return (
    matchOpenTagPrefixStep(suffix, propName, propName, region.length, state) ??
    matchOpenTagPrefixStep(
      suffix,
      toolName,
      STRING_PROP_TOOL_TAIL_SENTINEL,
      region.length,
      state
    ) ?? { kind: "next", pos: lt + 1 }
  );
}

function lastNonWhitespaceChar(text: string): string {
  for (let k = text.length - 1; k >= 1; k -= 1) {
    if (!END_TAG_WS_RE.test(text[k])) {
      return text[k];
    }
  }
  return "";
}

export function scanDeferredSiblingTagAt(
  region: string,
  lt: number,
  suffix: string,
  state: ToolCallEndScanState
): TagScanStep {
  DEFERRED_SIBLING_CLOSE_RE.lastIndex = lt;
  const closeSibling = DEFERRED_SIBLING_CLOSE_RE.exec(region);
  if (closeSibling) {
    if ((state.scanDeferredChildDepth ?? 0) === 0) {
      return { kind: "deferred-end" };
    }
    state.scanDeferredChildDepth = (state.scanDeferredChildDepth ?? 1) - 1;
    return { kind: "next", pos: lt + closeSibling[0].length };
  }
  DEFERRED_SIBLING_OPEN_RE.lastIndex = lt;
  const openSibling = DEFERRED_SIBLING_OPEN_RE.exec(region);
  if (openSibling) {
    if (!SELF_CLOSING_END_RE.test(openSibling[0])) {
      state.scanDeferredChildDepth = (state.scanDeferredChildDepth ?? 0) + 1;
    }
    return { kind: "next", pos: lt + openSibling[0].length };
  }
  if (DEFERRED_SIBLING_PREFIX_RE.test(suffix)) {
    const isClosePrefix = suffix.slice(1).trimStart().startsWith("/");
    if (suffix.length > 64 && !isClosePrefix) {
      state.scanOpenTagTailLastNonWs = lastNonWhitespaceChar(suffix);
      state.scanOpenTagTailPropName = DEFERRED_CHILD_TAIL_SENTINEL;
      return { kind: "next", pos: region.length };
    }
    return { kind: "carry" };
  }
  return (state.scanDeferredChildDepth ?? 0) === 0
    ? { kind: "deferred-end" }
    : { kind: "next", pos: lt + 1 };
}
