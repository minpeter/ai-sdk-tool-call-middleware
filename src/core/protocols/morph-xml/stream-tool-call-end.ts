import type {
  ScanRegionOffsetBase,
  TagScanStep,
  ToolCallEndMatch,
  ToolCallEndScanState,
} from "./stream-deferred-end";
import {
  classifyOpenTagPrefix,
  couldBeEndTagPrefix,
  DEFERRED_CHILD_TAIL_SENTINEL,
  END_TAG_WS_RE,
  getEndTagPattern,
  getOpenTagPattern,
  SELF_CLOSING_END_RE,
  STRING_PROP_TOOL_TAIL_SENTINEL,
  scanDeferredSiblingTagAt,
  scanInsideStringPropAt,
} from "./stream-deferred-end";

export type {
  DeferredToolCallEnd,
  ScanRegionOffsetBase,
  ToolCallEndMatch,
  ToolCallEndScanState,
} from "./stream-deferred-end";

const CDATA_OPEN = "<![CDATA[";
const CDATA_CLOSE = "]]>";
const DECLARATION_CLOSE = ">";
const COLLAPSE_WS_RE = /\s{2,}/g;

/** Length of the longest suffix of `text` that is a proper prefix of `token`. */
function partialTokenSuffixLength(text: string, token: string): number {
  for (let length = Math.min(text.length, token.length - 1); length > 0; ) {
    if (token.startsWith(text.slice(text.length - length))) {
      return length;
    }
    length -= 1;
  }
  return 0;
}

/**
 * A CDATA section, comment, declaration or processing instruction at `lt`:
 * its text is skipped (a `</tool>` inside it is not the call's end). Like
 * the generate scanner, `<!…` and `<?…` run to the next `>`.
 */
function skippedConstructAt(
  region: string,
  lt: number,
  state: ToolCallEndScanState
): TagScanStep | null {
  if (region.startsWith(CDATA_OPEN, lt)) {
    state.scanSkipUntil = CDATA_CLOSE;
    return { kind: "next", pos: lt + CDATA_OPEN.length };
  }
  const next = region[lt + 1];
  if (next !== "!" && next !== "?") {
    return null;
  }
  const suffix = region.slice(lt);
  if (suffix.length < CDATA_OPEN.length && CDATA_OPEN.startsWith(suffix)) {
    return { kind: "carry" }; // may still become a CDATA section
  }
  state.scanSkipUntil = DECLARATION_CLOSE;
  return { kind: "next", pos: lt + 2 };
}

function tryEnterStringPropAt(
  region: string,
  lt: number,
  suffix: string,
  stringProps: ReadonlySet<string>,
  state: ToolCallEndScanState
): TagScanStep | null {
  let sawPrefix = false;
  for (const propName of stringProps) {
    const openTag = getOpenTagPattern(propName);
    openTag.lastIndex = lt;
    const open = openTag.exec(region);
    if (open) {
      if (!SELF_CLOSING_END_RE.test(open[0])) {
        state.scanStringPropName = propName;
        state.scanStringPropDepth = 1;
        state.scanStringPropToolDepth = 0;
      }
      return { kind: "next", pos: lt + open[0].length };
    }
    const prefix = classifyOpenTagPrefix(suffix, propName);
    if (prefix?.kind === "prefix") {
      sawPrefix = true;
    } else if (prefix?.kind === "tail") {
      state.scanOpenTagTailLastNonWs = prefix.lastNonWs;
      state.scanOpenTagTailPropName = propName;
      return { kind: "next", pos: region.length };
    }
  }
  return sawPrefix ? { kind: "carry" } : null;
}

function matchOuterToolTagAt(
  region: string,
  lt: number,
  toolName: string,
  state: ToolCallEndScanState
): TagScanStep | null {
  const endTag = getEndTagPattern(toolName);
  endTag.lastIndex = lt;
  const close = endTag.exec(region);
  if (close) {
    if (state.scanDepth === 0) {
      state.scanDeferredEnd = null;
      state.scanDeferredAwaitingClose = false;
      state.scanDeferredChildDepth = 0;
      return { kind: "end", length: close[0].length };
    }
    state.scanDepth -= 1;
    return { kind: "next", pos: lt + close[0].length };
  }
  const openTag = getOpenTagPattern(toolName);
  openTag.lastIndex = lt;
  const open = openTag.exec(region);
  if (!open) {
    return null;
  }
  if (!SELF_CLOSING_END_RE.test(open[0])) {
    if (state.scanDeferredAwaitingClose && state.scanDeferredEnd != null) {
      return { kind: "deferred-end" };
    }
    state.scanDepth += 1;
  }
  return { kind: "next", pos: lt + open[0].length };
}

/** The tag (or tag prefix) at `lt`, outside skipped constructs. */
function scanTagAt(
  region: string,
  lt: number,
  toolName: string,
  state: ToolCallEndScanState,
  stringProps?: ReadonlySet<string> | null,
  offsetBase?: ScanRegionOffsetBase
): TagScanStep {
  const skipped = skippedConstructAt(region, lt, state);
  if (skipped) {
    return skipped;
  }
  const activeProp = state.scanStringPropName ?? null;
  if (activeProp !== null) {
    return scanInsideStringPropAt(
      region,
      lt,
      toolName,
      activeProp,
      state,
      offsetBase
    );
  }
  const toolTag = matchOuterToolTagAt(region, lt, toolName, state);
  if (toolTag) {
    return toolTag;
  }
  const suffix = region.slice(lt);
  if (
    state.scanDepth === 0 &&
    (state.scanDeferredChildDepth ?? 0) === 0 &&
    stringProps &&
    stringProps.size > 0
  ) {
    const propStep = tryEnterStringPropAt(
      region,
      lt,
      suffix,
      stringProps,
      state
    );
    if (propStep) {
      return propStep;
    }
  }
  if (couldBeEndTagPrefix(suffix, toolName)) {
    return { kind: "carry" };
  }
  const openPrefix = classifyOpenTagPrefix(suffix, toolName);
  if (openPrefix?.kind === "prefix") {
    return { kind: "carry" };
  }
  if (openPrefix?.kind === "tail") {
    state.scanOpenTagTailLastNonWs = openPrefix.lastNonWs;
    state.scanOpenTagTailPropName = null;
    return { kind: "next", pos: region.length };
  }
  return state.scanDeferredAwaitingClose
    ? scanDeferredSiblingTagAt(region, lt, suffix, state)
    : { kind: "next", pos: lt + 1 };
}

function commitOpenTagTailClose(
  lastNonWs: string,
  state: ToolCallEndScanState
): "deferred-end" | null {
  const tailProp = state.scanOpenTagTailPropName ?? null;
  state.scanOpenTagTailLastNonWs = null;
  state.scanOpenTagTailPropName = null;
  if (lastNonWs === "/") {
    return null;
  }
  if (tailProp === null) {
    if (state.scanDeferredAwaitingClose && state.scanDeferredEnd != null) {
      return "deferred-end";
    }
    state.scanDepth += 1;
    return null;
  }
  if (tailProp === STRING_PROP_TOOL_TAIL_SENTINEL) {
    if (state.scanDeferredEnd != null) {
      return "deferred-end";
    }
    state.scanStringPropToolDepth = (state.scanStringPropToolDepth ?? 0) + 1;
    return null;
  }
  if (tailProp === DEFERRED_CHILD_TAIL_SENTINEL) {
    state.scanDeferredChildDepth = (state.scanDeferredChildDepth ?? 0) + 1;
    return null;
  }
  if (state.scanStringPropName === tailProp) {
    state.scanStringPropDepth = (state.scanStringPropDepth ?? 1) + 1;
  } else {
    state.scanStringPropName = tailProp;
    state.scanStringPropDepth = 1;
    state.scanStringPropToolDepth = 0;
  }
  return null;
}

/**
 * Advances inside an already-matched `<\s*tag[\s/]` open-tag tail until
 * `>` (completing the tag), `<` (aborting it as plain text), or end of chunk.
 */
function consumeOpenTagTail(
  region: string,
  from: number,
  state: ToolCallEndScanState
): { deferredEnd?: true; pos: number } {
  let lastNonWs = state.scanOpenTagTailLastNonWs ?? "";
  for (let pos = from; pos < region.length; pos += 1) {
    const ch = region[pos];
    if (ch === "<") {
      const wasDeferredChild =
        state.scanOpenTagTailPropName === DEFERRED_CHILD_TAIL_SENTINEL;
      state.scanOpenTagTailLastNonWs = null;
      state.scanOpenTagTailPropName = null;
      if (
        (wasDeferredChild ||
          (state.scanDeferredAwaitingClose &&
            state.scanStringPropName == null)) &&
        (state.scanDeferredChildDepth ?? 0) === 0
      ) {
        return { deferredEnd: true, pos };
      }
      return { pos };
    }
    if (ch === ">") {
      const result = commitOpenTagTailClose(lastNonWs, state);
      return result === "deferred-end"
        ? { deferredEnd: true, pos: pos + 1 }
        : { pos: pos + 1 };
    }
    if (!END_TAG_WS_RE.test(ch)) {
      lastNonWs = ch;
    }
  }
  state.scanOpenTagTailLastNonWs = lastNonWs;
  return { pos: region.length };
}

function collapseCarryWhitespace(carry: string): {
  carry: string;
  dropped: number;
} {
  const collapsed = carry.replace(COLLAPSE_WS_RE, " ");
  return { carry: collapsed, dropped: carry.length - collapsed.length };
}

function hasNonWhitespaceBetween(
  text: string,
  from: number,
  to: number
): boolean {
  for (let idx = from; idx < to; idx += 1) {
    if (!END_TAG_WS_RE.test(text[idx])) {
      return true;
    }
  }
  return false;
}

function resolveDeferredEnd(
  state: ToolCallEndScanState
): ToolCallEndMatch | null {
  const deferred = state.scanDeferredEnd;
  if (!deferred) {
    return null;
  }
  state.scanCarry = "";
  state.scanCarryDroppedLength = 0;
  return { deferred: true, endIdx: deferred.endIdx, endPos: deferred.endPos };
}

function consumeSkippedConstruct(
  region: string,
  i: number,
  terminator: string,
  state: ToolCallEndScanState
): number | null {
  const close = region.indexOf(terminator, i);
  if (close === -1) {
    const rest = region.slice(i);
    state.scanCarry = rest.slice(
      rest.length - partialTokenSuffixLength(rest, terminator)
    );
    state.scanCarryDroppedLength = 0;
    return null;
  }
  state.scanSkipUntil = null;
  return close + terminator.length;
}

function hasDeferredBareGap(
  region: string,
  from: number,
  to: number,
  state: ToolCallEndScanState
): boolean {
  return Boolean(
    state.scanDeferredAwaitingClose &&
      state.scanStringPropName == null &&
      (state.scanDeferredChildDepth ?? 0) === 0 &&
      hasNonWhitespaceBetween(region, from, to)
  );
}

function applyTagScanStep(
  region: string,
  lt: number,
  step: TagScanStep,
  state: ToolCallEndScanState
):
  | { done: true; match: ToolCallEndMatch | null }
  | { done: false; pos: number } {
  if (step.kind === "deferred-end") {
    return { done: true, match: resolveDeferredEnd(state) };
  }
  if (step.kind === "end") {
    return { done: true, match: { index: lt, length: step.length } };
  }
  if (step.kind === "carry") {
    const { carry, dropped } = collapseCarryWhitespace(region.slice(lt));
    state.scanCarry = carry;
    state.scanCarryDroppedLength =
      lt === 0 ? state.scanCarryDroppedLength + dropped : dropped;
    return { done: true, match: null };
  }
  return { done: false, pos: step.pos };
}

/**
 * Finds the tool call's closing tag in `region` (the previous carry plus
 * newly appended text). As in the generate path, a closing tag inside a CDATA
 * section, comment or processing instruction is part of a value, one that
 * closes a nested element of the tool's name does not end the call, and one
 * inside a top-level string property is deferred until confirmed by the outer
 * close or immediately resolved if another call opener / top-level prose arrives.
 */
export function scanForToolCallEnd(
  region: string,
  toolName: string,
  state: ToolCallEndScanState,
  stringProps?: ReadonlySet<string> | null,
  offsetBase?: ScanRegionOffsetBase
): ToolCallEndMatch | null {
  let i = 0;
  while (i < region.length) {
    if (state.scanOpenTagTailLastNonWs !== null) {
      const tail = consumeOpenTagTail(region, i, state);
      if (tail.deferredEnd) {
        return resolveDeferredEnd(state);
      }
      i = tail.pos;
      continue;
    }
    if (state.scanSkipUntil !== null) {
      const next = consumeSkippedConstruct(
        region,
        i,
        state.scanSkipUntil,
        state
      );
      if (next === null) {
        return null;
      }
      i = next;
      continue;
    }
    const lt = region.indexOf("<", i);
    const gapEnd = lt === -1 ? region.length : lt;
    if (hasDeferredBareGap(region, i, gapEnd, state)) {
      return resolveDeferredEnd(state);
    }
    if (lt === -1) {
      break;
    }
    const outcome = applyTagScanStep(
      region,
      lt,
      scanTagAt(region, lt, toolName, state, stringProps, offsetBase),
      state
    );
    if (outcome.done) {
      return outcome.match;
    }
    i = outcome.pos;
  }
  state.scanCarry = "";
  state.scanCarryDroppedLength = 0;
  return null;
}
