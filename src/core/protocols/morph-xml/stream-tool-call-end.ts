import { escapeRegExp } from "../../../shared/regex";

/** The part of the streaming tool-call state the closing-tag scan keeps. */
export interface ToolCallEndScanState {
  /**
   * Suffix of the accumulated content that could still grow into the closing
   * tag or a CDATA marker. Only `scanCarry + newChunk` needs to be scanned per
   * chunk; everything before it is decided.
   */
  scanCarry: string;
  /** Whether the scan stopped inside a CDATA section. */
  scanInCdata: boolean;
}

// Module-level cache keyed by tool name, mirroring selfClosingTagCache in
// xml-tool-tag-scanner.ts. The keyspace is bounded by the set of tool names
// seen by the process, so eviction is unnecessary.
const endTagPatternCache = new Map<string, RegExp>();

/** Sticky `</\s*toolName\s*>`, matched at a known `<` position. */
function getEndTagPattern(toolName: string): RegExp {
  let pattern = endTagPatternCache.get(toolName);
  if (!pattern) {
    pattern = new RegExp(`</\\s*${escapeRegExp(toolName)}\\s*>`, "y");
    endTagPatternCache.set(toolName, pattern);
  }
  return pattern;
}

const END_TAG_WS_RE = /\s/;
const CDATA_OPEN = "<![CDATA[";
const CDATA_CLOSE = "]]>";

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
 * Finds the tool call's closing tag in `region` (the previous carry plus
 * newly appended text). A closing tag inside a CDATA section is part of a
 * value, as in the generate path. Updates the CDATA state and the carry: the
 * suffix that could still grow into a closing tag or a CDATA marker.
 */
export function scanForToolCallEnd(
  region: string,
  toolName: string,
  state: ToolCallEndScanState
): { index: number; length: number } | null {
  const endTag = getEndTagPattern(toolName);
  let i = 0;
  while (i < region.length) {
    if (state.scanInCdata) {
      const close = region.indexOf(CDATA_CLOSE, i);
      if (close === -1) {
        const rest = region.slice(i);
        state.scanCarry = rest.slice(
          rest.length - partialTokenSuffixLength(rest, CDATA_CLOSE)
        );
        return null;
      }
      state.scanInCdata = false;
      i = close + CDATA_CLOSE.length;
      continue;
    }
    const lt = region.indexOf("<", i);
    if (lt === -1) {
      break;
    }
    if (region.startsWith(CDATA_OPEN, lt)) {
      state.scanInCdata = true;
      i = lt + CDATA_OPEN.length;
      continue;
    }
    endTag.lastIndex = lt;
    const match = endTag.exec(region);
    if (match) {
      return { index: lt, length: match[0].length };
    }
    const suffix = region.slice(lt);
    if (
      couldBeEndTagPrefix(suffix, toolName) ||
      (suffix.length < CDATA_OPEN.length && CDATA_OPEN.startsWith(suffix))
    ) {
      state.scanCarry = suffix;
      return null;
    }
    i = lt + 1;
  }
  state.scanCarry = "";
  return null;
}
