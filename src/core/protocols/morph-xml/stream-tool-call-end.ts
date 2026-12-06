import { escapeRegExp } from "../../../shared/regex";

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
  /** True once a `</toolName>` was deferred while inside an open string property. */
  scanDeferredEnd?: boolean;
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
}

// Module-level cache keyed by tool name, mirroring selfClosingTagCache in
// xml-tool-tag-scanner.ts. The keyspace is bounded by the set of tool names
// seen by the process, so eviction is unnecessary.
const endTagPatternCache = new Map<string, RegExp>();
const openTagPatternCache = new Map<string, RegExp>();

/** Sticky `</\s*toolName\s*>`, matched at a known `<` position. */
function getEndTagPattern(toolName: string): RegExp {
  let pattern = endTagPatternCache.get(toolName);
  if (!pattern) {
    pattern = new RegExp(`</\\s*${escapeRegExp(toolName)}\\s*>`, "y");
    endTagPatternCache.set(toolName, pattern);
  }
  return pattern;
}

/** Sticky `<\s*toolName ...>` (not self-closing is checked by the caller). */
function getOpenTagPattern(toolName: string): RegExp {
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

const END_TAG_WS_RE = /\s/;
const SELF_CLOSING_END_RE = /\/\s*>$/;
const CDATA_OPEN = "<![CDATA[";
const CDATA_CLOSE = "]]>";
const DECLARATION_CLOSE = ">";

/**
 * True when `suffix` (which starts with `<`) could still grow into
 * `</\s*toolName\s*>` with future chunks. Used to compute how far the
 * closing-tag search can safely skip on the next scan.
 */
function couldBeEndTagPrefix(suffix: string, toolName: string): boolean {
  let i = 1; // suffix[0] === "<"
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
    return true; // partial (or empty) name so far
  }
  if (j < toolName.length) {
    return false; // diverged from the tool name
  }
  // Full name matched; only trailing whitespace may remain (a `>` here would
  // have completed the tag and been found by the scan).
  while (i < suffix.length && END_TAG_WS_RE.test(suffix[i])) {
    i += 1;
  }
  return i >= suffix.length;
}

/**
 * Classifies `suffix` (which starts with `<`) as a partial opening tag of
 * `toolName`:
 * - `"prefix"`: still inside `<\s*toolName` (bounded length; safe to carry).
 * - `"tail"`: `<\s*toolName` plus a delimiter (`\s` or `/`) already matched,
 *   waiting for `>` or `<`; carries only the last non-whitespace char so long
 *   unterminated `<toolName ...` tails stay O(1) memory and O(N) time.
 * - `null`: cannot grow into an opening tag of `toolName`.
 */
function classifyOpenTagPrefix(
  suffix: string,
  toolName: string
): { kind: "prefix" } | { kind: "tail"; lastNonWs: string } | null {
  let i = 1; // suffix[0] === "<"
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

type TagScanStep =
  | { kind: "end"; length: number }
  | { kind: "next"; pos: number }
  | { kind: "carry" };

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

function scanInsideStringPropAt(
  region: string,
  lt: number,
  toolName: string,
  propName: string,
  state: ToolCallEndScanState
): TagScanStep {
  const propEnd = getEndTagPattern(propName);
  propEnd.lastIndex = lt;
  const closeProp = propEnd.exec(region);
  if (closeProp) {
    const nextDepth = (state.scanStringPropDepth ?? 1) - 1;
    state.scanStringPropDepth = nextDepth;
    if (nextDepth <= 0) {
      state.scanStringPropName = null;
      state.scanStringPropDepth = 0;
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
  const toolEnd = getEndTagPattern(toolName);
  toolEnd.lastIndex = lt;
  const closeTool = toolEnd.exec(region);
  if (closeTool) {
    state.scanDeferredEnd = true;
    return { kind: "next", pos: lt + closeTool[0].length };
  }
  const suffix = region.slice(lt);
  if (
    couldBeEndTagPrefix(suffix, propName) ||
    couldBeEndTagPrefix(suffix, toolName)
  ) {
    return { kind: "carry" };
  }
  const openPrefix = classifyOpenTagPrefix(suffix, propName);
  if (openPrefix?.kind === "prefix") {
    return { kind: "carry" };
  }
  if (openPrefix?.kind === "tail") {
    state.scanOpenTagTailLastNonWs = openPrefix.lastNonWs;
    state.scanOpenTagTailPropName = propName;
    return { kind: "next", pos: region.length };
  }
  return { kind: "next", pos: lt + 1 };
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

/** The tag (or tag prefix) at `lt`, outside skipped constructs. */
function scanTagAt(
  region: string,
  lt: number,
  toolName: string,
  state: ToolCallEndScanState,
  stringProps?: ReadonlySet<string> | null
): TagScanStep {
  const skipped = skippedConstructAt(region, lt, state);
  if (skipped) {
    return skipped;
  }
  const activeProp = state.scanStringPropName ?? null;
  if (activeProp !== null) {
    return scanInsideStringPropAt(region, lt, toolName, activeProp, state);
  }
  const endTag = getEndTagPattern(toolName);
  endTag.lastIndex = lt;
  const close = endTag.exec(region);
  if (close) {
    if (state.scanDepth === 0) {
      return { kind: "end", length: close[0].length };
    }
    state.scanDepth -= 1;
    return { kind: "next", pos: lt + close[0].length };
  }
  const openTag = getOpenTagPattern(toolName);
  openTag.lastIndex = lt;
  const open = openTag.exec(region);
  if (open) {
    if (!SELF_CLOSING_END_RE.test(open[0])) {
      state.scanDepth += 1;
    }
    return { kind: "next", pos: lt + open[0].length };
  }
  const suffix = region.slice(lt);
  if (state.scanDepth === 0 && stringProps && stringProps.size > 0) {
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
  return { kind: "next", pos: lt + 1 };
}

function commitOpenTagTailClose(
  lastNonWs: string,
  state: ToolCallEndScanState
): void {
  if (lastNonWs !== "/") {
    const tailProp = state.scanOpenTagTailPropName ?? null;
    if (tailProp === null) {
      state.scanDepth += 1;
    } else if (state.scanStringPropName === tailProp) {
      state.scanStringPropDepth = (state.scanStringPropDepth ?? 1) + 1;
    } else {
      state.scanStringPropName = tailProp;
      state.scanStringPropDepth = 1;
    }
  }
  state.scanOpenTagTailLastNonWs = null;
  state.scanOpenTagTailPropName = null;
}

/**
 * Advances inside an already-matched `<\s*tag[\s/]` open-tag tail until
 * `>` (completing the tag), `<` (aborting it as plain text), or end of chunk.
 */
function consumeOpenTagTail(
  region: string,
  from: number,
  state: ToolCallEndScanState
): number {
  let lastNonWs = state.scanOpenTagTailLastNonWs ?? "";
  for (let pos = from; pos < region.length; pos += 1) {
    const ch = region[pos];
    if (ch === "<") {
      state.scanOpenTagTailLastNonWs = null;
      state.scanOpenTagTailPropName = null;
      return pos;
    }
    if (ch === ">") {
      commitOpenTagTailClose(lastNonWs, state);
      return pos + 1;
    }
    if (!END_TAG_WS_RE.test(ch)) {
      lastNonWs = ch;
    }
  }
  state.scanOpenTagTailLastNonWs = lastNonWs;
  return region.length;
}

const COLLAPSE_WS_RE = /\s{2,}/g;

/**
 * Collapses repeated whitespace runs in a carried tag prefix to a single space
 * so `scanCarry` stays O(toolName.length), returning the collapsed string and
 * how many characters were dropped for offset restoration.
 */
function collapseCarryWhitespace(carry: string): {
  carry: string;
  dropped: number;
} {
  const collapsed = carry.replace(COLLAPSE_WS_RE, " ");
  return { carry: collapsed, dropped: carry.length - collapsed.length };
}

/**
 * Finds the tool call's closing tag in `region` (the previous carry plus
 * newly appended text). As in the generate path, a closing tag inside a CDATA
 * section, comment or processing instruction is part of a value, and one
 * that closes a nested element of the tool's name does not end the call.
 * Updates the scan state and the carry: the suffix that could still grow
 * into one of those tags or a construct's marker.
 */
export function scanForToolCallEnd(
  region: string,
  toolName: string,
  state: ToolCallEndScanState,
  stringProps?: ReadonlySet<string> | null
): { index: number; length: number } | null {
  let i = 0;
  while (i < region.length) {
    if (state.scanOpenTagTailLastNonWs !== null) {
      i = consumeOpenTagTail(region, i, state);
      continue;
    }
    const terminator = state.scanSkipUntil;
    if (terminator !== null) {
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
      i = close + terminator.length;
      continue;
    }
    const lt = region.indexOf("<", i);
    if (lt === -1) {
      break;
    }
    const step = scanTagAt(region, lt, toolName, state, stringProps);
    if (step.kind === "end") {
      return { index: lt, length: step.length };
    }
    if (step.kind === "carry") {
      const { carry, dropped } = collapseCarryWhitespace(region.slice(lt));
      state.scanCarry = carry;
      state.scanCarryDroppedLength =
        lt === 0 ? state.scanCarryDroppedLength + dropped : dropped;
      return null;
    }
    i = step.pos;
  }
  state.scanCarry = "";
  state.scanCarryDroppedLength = 0;
  return null;
}
