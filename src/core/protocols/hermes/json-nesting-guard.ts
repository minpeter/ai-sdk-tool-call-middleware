export interface JsonDepthScanState {
  depth: number;
  escaping: boolean;
  inString: boolean;
}

/**
 * Maximum structural nesting (`{`/`[`) accepted for tool-call JSON.
 * Keeps recursive parsers/stringifiers from stack-overflowing on pathological
 * input; matches MAX_ARGUMENT_SHAPE_DEPTH / bare-call nesting limits.
 */
export const MAX_TOOL_CALL_JSON_NESTING_DEPTH = 256;

interface NestingScanState {
  depth: number;
  escaping: boolean;
  quote: '"' | "'" | null;
}

function consumeNestingStringChar(
  state: NestingScanState,
  char: string
): boolean {
  if (state.quote === null) {
    return false;
  }
  if (state.escaping) {
    state.escaping = false;
  } else if (char === "\\") {
    state.escaping = true;
  } else if (char === state.quote) {
    state.quote = null;
  }
  return true;
}

function skipNestingComment(text: string, index: number): number | null {
  if (text.charAt(index) !== "/") {
    return null;
  }
  const next = text.charAt(index + 1);
  if (next === "/") {
    const lineEnd = text.indexOf("\n", index + 2);
    return lineEnd === -1 ? -1 : lineEnd;
  }
  if (next === "*") {
    const blockEnd = text.indexOf("*/", index + 2);
    return blockEnd === -1 ? -1 : blockEnd + 1;
  }
  return null;
}

function applyNestingDepthChar(
  state: NestingScanState,
  char: string,
  maxDepth: number
): boolean {
  if (char === "{" || char === "[") {
    state.depth += 1;
    return state.depth > maxDepth;
  }
  if ((char === "}" || char === "]") && state.depth > 0) {
    state.depth -= 1;
  }
  return false;
}

/**
 * O(n) scan: true when `{`/`[` nesting (outside strings/comments) exceeds
 * `maxDepth`. Used as a fail-closed preflight before recursive RJSON/JSON
 * parse or stringify.
 */
export function exceedsToolCallJsonNestingDepth(
  text: string,
  maxDepth: number = MAX_TOOL_CALL_JSON_NESTING_DEPTH
): boolean {
  const state: NestingScanState = { depth: 0, escaping: false, quote: null };

  for (let index = 0; index < text.length; index += 1) {
    const char = text.charAt(index);

    if (consumeNestingStringChar(state, char)) {
      continue;
    }

    if (char === '"' || char === "'") {
      state.quote = char;
      continue;
    }

    const commentIndex = skipNestingComment(text, index);
    if (commentIndex !== null) {
      if (commentIndex === -1) {
        return false;
      }
      index = commentIndex;
      continue;
    }

    if (applyNestingDepthChar(state, char, maxDepth)) {
      return true;
    }
  }

  return false;
}

export function consumeJsonStringScanChar(
  state: JsonDepthScanState,
  char: string
): boolean {
  if (state.escaping) {
    state.escaping = false;
    return true;
  }
  if (state.inString) {
    if (char === "\\") {
      state.escaping = true;
    } else if (char === '"') {
      state.inString = false;
    }
    return true;
  }
  if (char === '"') {
    state.inString = true;
    return true;
  }
  return false;
}

export function consumeJsonDepthOpen(
  state: JsonDepthScanState,
  char: string
): boolean {
  if (!(char === "{" || char === "[")) {
    return false;
  }
  state.depth += 1;
  return true;
}

export function consumeJsonDepthClose(
  state: JsonDepthScanState,
  char: string
): "top-level-close" | "nested-close" | "none" {
  if (!(char === "}" || char === "]")) {
    return "none";
  }
  if (state.depth > 0) {
    state.depth -= 1;
    return "nested-close";
  }
  return "top-level-close";
}

export function consumeExistingJsonString(
  state: JsonDepthScanState,
  char: string
): boolean {
  if (!state.inString) {
    return false;
  }
  if (state.escaping) {
    state.escaping = false;
  } else if (char === "\\") {
    state.escaping = true;
  } else if (char === '"') {
    state.inString = false;
  }
  return true;
}

export function consumeJsonObjectDepth(
  state: JsonDepthScanState,
  char: string
): boolean {
  if (char === "{") {
    state.depth += 1;
    return true;
  }
  if (char === "}") {
    state.depth = Math.max(0, state.depth - 1);
    return true;
  }
  return false;
}

/** Where an RJSON `'…'` string may start: as a key or a value. */
const RJSON_TOKEN_START_CHARS = new Set(["{", "[", ",", ":"]);
const RJSON_BLANK_RE = /\s/;

/** Index of the quote that closes the string opened at `open`, or -1. */
function findRjsonStringEnd(text: string, open: number): number {
  const quote = text[open];
  for (let index = open + 1; index < text.length; index += 1) {
    const char = text[index];
    if (char === "\\") {
      index += 1;
    } else if (char === quote) {
      return index;
    }
  }
  return -1;
}

/**
 * Index of the last character of the `//` comment at `open`. Like the RJSON
 * lexer, a `//` comment needs a line break to end it.
 */
function findRjsonLineCommentEnd(text: string, open: number): number {
  for (let index = open + 2; index < text.length; index += 1) {
    if (text[index] === "\n" || text[index] === "\r") {
      return index;
    }
  }
  return -1;
}

/**
 * Index of the `/` that closes the `/*` comment at `open`, or -1.
 */
function findRjsonBlockCommentEnd(text: string, open: number): number {
  const end = text.indexOf("*/", open + 2);
  return end === -1 ? -1 : end + 1;
}

interface RjsonSkipState {
  blockCommentUnclosed: boolean;
  lineCommentUnclosed: boolean;
  previous: string;
  singleQuoteUnclosed: boolean;
}

/**
 * Inside the call's value: where the string or comment that starts at
 * `index` ends, `"unclosed-string"` for a `"…` that runs to the end, or null
 * when none starts there. A terminator that is missing once is missing for
 * every later opener of the same kind, so it is not searched for again.
 */
function skipRjsonStringOrComment(
  text: string,
  index: number,
  state: RjsonSkipState
): number | "unclosed-string" | null {
  const char = text[index];
  const next = text[index + 1];
  if (char === '"') {
    const end = findRjsonStringEnd(text, index);
    state.previous = char;
    return end === -1 ? "unclosed-string" : end;
  }
  if (
    char === "'" &&
    !state.singleQuoteUnclosed &&
    RJSON_TOKEN_START_CHARS.has(state.previous)
  ) {
    const end = findRjsonStringEnd(text, index);
    state.singleQuoteUnclosed = end === -1;
    if (end === -1) {
      return null;
    }
    state.previous = char;
    return end;
  }
  if (char === "/" && next === "/" && !state.lineCommentUnclosed) {
    const end = findRjsonLineCommentEnd(text, index);
    state.lineCommentUnclosed = end === -1;
    return end === -1 ? null : end;
  }
  if (char === "/" && next === "*" && !state.blockCommentUnclosed) {
    const end = findRjsonBlockCommentEnd(text, index);
    state.blockCommentUnclosed = end === -1;
    return end === -1 ? null : end;
  }
  return null;
}

function nextRjsonDepth(char: string, depth: number): number {
  if (char === "{" || char === "[") {
    return depth + 1;
  }
  return (char === "}" || char === "]") && depth > 0 ? depth - 1 : depth;
}

/**
 * True when `tag` appears outside the RJSON strings and comments of the
 * call's value, where it separates calls (`{…}<tool_call>{…}`). Inside a
 * `"…"` or `'…'` value, or a `//` or `/* … *\/` comment, it is argument
 * text. Before and after the value nothing hides it, so an apostrophe in
 * prose between two calls (`{…} I'll check <tool_call>{…}`) does not.
 * The scan is linear.
 */
export function containsTagOutsideRjsonStrings(
  text: string,
  tag: string
): boolean {
  if (!text.includes(tag)) {
    return false;
  }
  let depth = 0;
  const state: RjsonSkipState = {
    blockCommentUnclosed: false,
    lineCommentUnclosed: false,
    previous: "",
    singleQuoteUnclosed: false,
  };
  for (let index = 0; index < text.length; index += 1) {
    const char = text[index] ?? "";
    const end = depth > 0 ? skipRjsonStringOrComment(text, index, state) : null;
    if (end === "unclosed-string") {
      // The value was cut inside a string: the rest is argument text.
      return false;
    }
    if (end !== null) {
      index = end;
      continue;
    }
    if (char === tag[0] && text.startsWith(tag, index)) {
      return true;
    }
    depth = nextRjsonDepth(char, depth);
    if (!RJSON_BLANK_RE.test(char)) {
      state.previous = char;
    }
  }
  return false;
}
