import {
  isAsciiWhitespace,
  isTagBoundaryChar,
  skipAsciiWhitespace,
  toLowerCaseSameLength,
} from "./call-syntax";

const TRAILING_WHITESPACE_RE = /\s+$/u;
const TRAILING_ECHOED_PARAM_CLOSE_RE =
  /<\s*\/\s*(?:parameter|param|argument|arg)\s*=\s*[^<>]*$/i;
const CALL_BOUNDARY_RE =
  /<\s*\/?\s*(?:tool_call|function|call|tool|invoke)(?=[\s/>=]|$)/i;

const QWEN3CODER_PROGRESS_HOLDBACK_TAG_PREFIXES = [
  "</parameter>",
  "</param>",
  "</argument>",
  "</arg>",
  "</arg_value>",
  "</function>",
  "</call>",
  "</tool>",
  "</invoke>",
  "</tool_call>",
  "<parameter=",
  "<param=",
  "<argument=",
  "<arg=",
  "<arg_key>",
  "<arg_value>",
  "<![cdata[",
];

/**
 * Parses the tail of a closing parameter tag right after its tag name:
 * either `>` (`</parameter>`) or an echoed shorthand parameter name
 * (`</parameter=limit>`, `</parameter="limit">`, `</parameter=parameter>`).
 */
export function parseCloseTagTailAfterName(
  textLower: string,
  afterName: number
): { closeParamNameLower: string | null; gt: number } | null {
  let i = skipAsciiWhitespace(textLower, afterName);
  if (textLower[i] === ">") {
    return { closeParamNameLower: null, gt: i };
  }
  if (textLower[i] !== "=") {
    return null;
  }
  i = skipAsciiWhitespace(textLower, i + 1);
  let closeParamNameLower = "";
  const quote = textLower[i] ?? "";
  if (quote === '"' || quote === "'") {
    const endQuote = textLower.indexOf(quote, i + 1);
    if (endQuote === -1) {
      return null;
    }
    closeParamNameLower = textLower.slice(i + 1, endQuote).trim();
    i = endQuote + 1;
  } else {
    const nameStart = i;
    while (i < textLower.length) {
      const ch = textLower[i] ?? "";
      if (isAsciiWhitespace(ch) || ch === ">" || ch === "/" || ch === "<") {
        break;
      }
      i += 1;
    }
    closeParamNameLower = textLower.slice(nameStart, i).trim();
  }
  if (closeParamNameLower.length === 0) {
    return null;
  }
  const gt = skipAsciiWhitespace(textLower, i);
  if (textLower[gt] !== ">") {
    return null;
  }
  return { closeParamNameLower, gt };
}

export function parseMatchingTagHeader(
  textLower: string,
  lt: number,
  tagNameLower: string,
  expectedCloseParamNameLower: string | null
):
  | { isClosing: true; gt: number }
  | { isClosing: false; afterName: number }
  | null {
  let i = skipAsciiWhitespace(textLower, lt + 1);
  const isClosing = textLower[i] === "/";
  if (isClosing) {
    i += 1;
    i = skipAsciiWhitespace(textLower, i);
  }
  if (!textLower.startsWith(tagNameLower, i)) {
    return null;
  }

  const afterName = i + tagNameLower.length;
  const boundary = textLower[afterName] ?? "";
  if (isClosing) {
    const validCloseBoundary =
      isTagBoundaryChar(boundary) ||
      (boundary === "=" && expectedCloseParamNameLower !== null);
    if (boundary && !validCloseBoundary) {
      return null;
    }
    const tail = parseCloseTagTailAfterName(textLower, afterName);
    if (!tail) {
      return null;
    }
    if (
      tail.closeParamNameLower !== null &&
      !(
        expectedCloseParamNameLower !== null &&
        (tail.closeParamNameLower === expectedCloseParamNameLower ||
          tail.closeParamNameLower === tagNameLower)
      )
    ) {
      return null;
    }
    return { isClosing: true, gt: tail.gt };
  }

  const validOpenBoundary = isTagBoundaryChar(boundary) || boundary === "=";
  if (boundary && !validOpenBoundary) {
    return null;
  }

  return { isClosing: false, afterName };
}

export function isSelfClosingXmlTag(
  textLower: string,
  lt: number,
  gt: number
): boolean {
  return textLower
    .slice(lt, gt + 1)
    .trimEnd()
    .endsWith("/>");
}

function trailingPotentialTagStartIndex(
  lowerValue: string,
  candidates: readonly string[]
): number | null {
  let cut: number | null = null;
  for (const candidate of candidates) {
    const maxLen = Math.min(candidate.length - 1, lowerValue.length);
    for (let len = maxLen; len > 0; len -= 1) {
      if (lowerValue.endsWith(candidate.slice(0, len))) {
        const index = lowerValue.length - len;
        if (cut === null || index < cut) {
          cut = index;
        }
        break;
      }
    }
  }
  return cut;
}

/**
 * Streaming progress deltas must only contain value text that is certain to
 * survive final parsing: a trailing run that could still turn into a closing
 * tag (`</parameter…` or `</parameter=…`), a CDATA section whose terminator
 * has not arrived (unwrapped on the final pass), and trailing whitespace (the
 * final layout newline is removed) are held back until resolved.
 */
export function sanitizePartialParamValueForProgress(
  partial: { name: string; value: string } | null,
  extraHoldbackTags: readonly string[]
): { name: string; value: string } | null {
  if (!partial) {
    return null;
  }
  let { value } = partial;
  const cdataOpen = value.indexOf("<![CDATA[");
  if (cdataOpen !== -1) {
    value = value.slice(0, cdataOpen);
  }
  const boundaryTag = CALL_BOUNDARY_RE.exec(value);
  if (boundaryTag) {
    value = value.slice(0, boundaryTag.index);
  }
  const echoedParamClose = TRAILING_ECHOED_PARAM_CLOSE_RE.exec(value);
  if (echoedParamClose) {
    value = value.slice(0, echoedParamClose.index);
  }
  const cut = trailingPotentialTagStartIndex(toLowerCaseSameLength(value), [
    ...QWEN3CODER_PROGRESS_HOLDBACK_TAG_PREFIXES,
    ...extraHoldbackTags,
  ]);
  if (cut !== null) {
    value = value.slice(0, cut);
  }
  value = value.replace(TRAILING_WHITESPACE_RE, "");
  // A trailing lone high surrogate (a chunk boundary split an emoji) would be
  // JSON-escaped now but emitted raw once paired, breaking delta extension.
  const lastCode = value.charCodeAt(value.length - 1);
  if (lastCode >= 0xd8_00 && lastCode <= 0xdb_ff) {
    value = value.slice(0, -1);
  }
  return value === partial.value ? partial : { name: partial.name, value };
}
