import { escapeRegExp } from "../../../shared/regex";
import { unescapeXml } from "../../../shared/xml-escape";
import { QWEN3CODER_VALUE_ELEMENT_WRAPPER_RE as VALUE_ELEMENT_WRAPPER_RE } from "../../utils/codecs/qwen3coder-call-markup";
import {
  CALL_SHORTHAND_VALUE_RE,
  isAsciiWhitespace,
  isTagBoundaryChar,
  isTagNameBoundaryChar,
  QWEN3CODER_TOOL_PARSER_CALL_TAG_NAMES,
  skipAsciiWhitespace,
} from "./call-syntax";
import { unwrapCdataSections } from "./cdata";
import {
  isSelfClosingXmlTag,
  parseMatchingTagHeader,
} from "./param-tag-closing";
import type { Qwen3CoderParamValueKind } from "./value-decoding";
import {
  decodeQwen3CoderParamValueText,
  stableQwen3CoderParamValuePrefix,
} from "./value-decoding";

export type Qwen3CoderToolParserParamTagParseResult =
  | {
      kind: "match";
      start: number;
      end: number;
      name: string;
      value: string;
      truncated?: true;
    }
  | {
      kind: "partial";
      start: number;
      openEnd: number | null;
      name?: string;
      value?: string;
      truncated?: true;
    }
  | {
      kind: "skip";
      start: number;
      end: number;
    };

const attrValueRegExpCache = new Map<string, RegExp>();

export function findTagEndIndex(
  text: string,
  startIndex: number
): number | null {
  let quote: '"' | "'" | null = null;
  let expectingValueStart = false;
  let inUnquotedValue = false;
  for (let i = startIndex; i < text.length; i += 1) {
    const ch = text[i] ?? "";
    if (quote) {
      if (ch === quote) {
        quote = null;
      }
      continue;
    }
    if (ch === ">") {
      return i;
    }
    if (isAsciiWhitespace(ch)) {
      inUnquotedValue = false;
      continue;
    }
    if ((ch === '"' || ch === "'") && expectingValueStart && !inUnquotedValue) {
      quote = ch;
      expectingValueStart = false;
      continue;
    }
    if (ch === "=" && !inUnquotedValue) {
      expectingValueStart = true;
      continue;
    }
    if (expectingValueStart) {
      expectingValueStart = false;
      inUnquotedValue = true;
    }
  }
  return null;
}

export function parseShorthandValue(
  openTag: string,
  tagNameLower: string
): string | null {
  let i = 1;
  i = skipAsciiWhitespace(openTag, i);
  if (!openTag.toLowerCase().startsWith(tagNameLower, i)) {
    return null;
  }
  i += tagNameLower.length;
  i = skipAsciiWhitespace(openTag, i);
  if (openTag[i] !== "=") {
    return null;
  }
  i += 1;
  i = skipAsciiWhitespace(openTag, i);

  const quote = openTag[i] ?? "";
  if (quote === '"' || quote === "'") {
    const end = openTag.indexOf(quote, i + 1);
    if (end === -1) {
      return null;
    }
    return openTag.slice(i + 1, end);
  }

  const start = i;
  while (i < openTag.length) {
    const ch = openTag[i] ?? "";
    if (isAsciiWhitespace(ch) || ch === ">" || ch === "/") {
      break;
    }
    i += 1;
  }
  const value = openTag.slice(start, i);
  return value.length > 0 ? value : null;
}

function extractLowerParamNameFromOpenTag(
  openTagLower: string,
  tagNameLower: string
): string | null {
  const shorthand = parseShorthandValue(openTagLower, tagNameLower);
  if (shorthand !== null) {
    const trimmed = unescapeXml(shorthand).trim();
    if (trimmed.length > 0) {
      return trimmed;
    }
  }
  const attr = getAttributeValue(openTagLower, "name");
  return attr && attr.length > 0 ? attr : null;
}

/**
 * Finds the close tag matching an already-open `tagNameLower` element.
 * `textLower` must be a CDATA-masked lowercase copy (see cdataMaskedLower),
 * so markup inside CDATA sections is never matched. When `expectedParamNameLower`
 * is provided, also accepts echoed-name closing tags (`</parameter=NAME>` or
 * `</parameter=parameter>`) matching the currently open parameter frame.
 */
export function findClosingTagEnd(
  textLower: string,
  startIndex: number,
  tagNameLower: string,
  expectedParamNameLower?: string | null
): { start: number; end: number } | null {
  const openNames: Array<string | null> = [expectedParamNameLower ?? null];
  let index = startIndex;
  while (true) {
    const lt = textLower.indexOf("<", index);
    if (lt === -1) {
      return null;
    }

    const expectedCloseName = openNames.at(-1) ?? null;
    const header = parseMatchingTagHeader(
      textLower,
      lt,
      tagNameLower,
      expectedCloseName
    );
    if (!header) {
      index = lt + 1;
      continue;
    }

    if (header.isClosing) {
      openNames.pop();
      if (openNames.length === 0) {
        return { start: lt, end: header.gt + 1 };
      }
      index = header.gt + 1;
      continue;
    }

    const gt = textLower.indexOf(">", header.afterName);
    if (gt === -1) {
      return null;
    }

    if (!isSelfClosingXmlTag(textLower, lt, gt)) {
      const nestedName =
        expectedCloseName === null
          ? null
          : extractLowerParamNameFromOpenTag(
              textLower.slice(lt, gt + 1),
              tagNameLower
            );
      openNames.push(nestedName);
    }
    index = gt + 1;
  }
}

function findClosingTagStartWithBoundary(
  lowerText: string,
  valueStart: number,
  tagNameLower: string,
  allowEndOfStringBoundary: boolean
): number {
  const needle = `</${tagNameLower}`;
  let searchIndex = valueStart;

  while (searchIndex < lowerText.length) {
    const found = lowerText.indexOf(needle, searchIndex);
    if (found === -1) {
      return -1;
    }
    const nextChar = lowerText[found + needle.length] ?? "";
    if (nextChar === "" && !allowEndOfStringBoundary) {
      searchIndex = found + needle.length;
      continue;
    }
    if (isTagBoundaryChar(nextChar)) {
      return found;
    }
    searchIndex = found + needle.length;
  }

  return -1;
}

export function toSupportedCallEndTagName(
  tagNameLower: string | null | undefined
): string | null {
  const normalized = tagNameLower?.trim().toLowerCase() ?? "";
  if (!normalized) {
    return null;
  }
  return QWEN3CODER_TOOL_PARSER_CALL_TAG_NAMES.has(normalized)
    ? normalized
    : null;
}

/**
 * Index of `<tagNameLower` followed by a tag-name boundary. A match at the
 * very end of the text has no boundary character yet; it counts only with
 * `allowEndOfString` (the text is final), since a stream chunk may still
 * turn `<tool` into `<toolbar>`.
 */
function indexOfTagOpenWithBoundary(
  lowerText: string,
  fromIndex: number,
  tagNameLower: string,
  allowEndOfString: boolean
): number {
  const needle = `<${tagNameLower}`;
  let from = fromIndex;
  while (true) {
    const index = lowerText.indexOf(needle, from);
    if (index === -1) {
      return -1;
    }
    const next = lowerText[index + needle.length];
    if (
      (next !== undefined || allowEndOfString) &&
      isTagNameBoundaryChar(next)
    ) {
      return index;
    }
    from = index + 1;
  }
}

export function findUnclosedParamBoundaryIndex(
  lowerText: string,
  valueStart: number,
  callEndTagNameLower: string | null,
  allowEndOfString: boolean,
  schemaParamNames?: Map<string, string> | null
): number | null {
  const normalizedCallEndTag = toSupportedCallEndTagName(callEndTagNameLower);
  const callCloseIndex = normalizedCallEndTag
    ? findClosingTagStartWithBoundary(
        lowerText,
        valueStart,
        normalizedCallEndTag,
        allowEndOfString
      )
    : findClosingTagStartWithBoundary(
        lowerText,
        valueStart,
        "function",
        allowEndOfString
      );

  const indices = [
    indexOfTagOpenWithBoundary(
      lowerText,
      valueStart,
      "parameter",
      allowEndOfString
    ),
    indexOfTagOpenWithBoundary(
      lowerText,
      valueStart,
      "param",
      allowEndOfString
    ),
    indexOfTagOpenWithBoundary(
      lowerText,
      valueStart,
      "argument",
      allowEndOfString
    ),
    indexOfTagOpenWithBoundary(lowerText, valueStart, "arg", allowEndOfString),
    indexOfTagOpenWithBoundary(
      lowerText,
      valueStart,
      "arg_key",
      allowEndOfString
    ),
    callCloseIndex,
    findClosingTagStartWithBoundary(
      lowerText,
      valueStart,
      "tool_call",
      allowEndOfString
    ),
    indexOfTagOpenWithBoundary(
      lowerText,
      valueStart,
      "function",
      allowEndOfString
    ),
    indexOfTagOpenWithBoundary(lowerText, valueStart, "call", allowEndOfString),
    indexOfTagOpenWithBoundary(lowerText, valueStart, "tool", allowEndOfString),
    indexOfTagOpenWithBoundary(
      lowerText,
      valueStart,
      "invoke",
      allowEndOfString
    ),
  ].filter((index) => index !== -1);

  if (schemaParamNames) {
    for (const nameLower of schemaParamNames.keys()) {
      const index = indexOfTagOpenWithBoundary(
        lowerText,
        valueStart,
        nameLower,
        allowEndOfString
      );
      if (index !== -1) {
        indices.push(index);
      }
    }
  }

  if (indices.length === 0) {
    return null;
  }
  return Math.min(...indices);
}

const VALUE_WRAPPER_OPEN_PREFIX = "<value";
const VALUE_WRAPPER_OPEN_RE = /^<value\s*(?:>|$)/i;

/**
 * Whether `value` may still turn out to be wrapped in `<value>…</value>` (or
 * has no non-whitespace content yet to tell), so emitting its current text
 * would not be a prefix of the unwrapped final value.
 */
function mayHaveValueElementWrapper(value: string): boolean {
  const trimmedStart = value.trimStart();
  if (trimmedStart.length === 0) {
    return true;
  }
  if (trimmedStart.length < VALUE_WRAPPER_OPEN_PREFIX.length) {
    return VALUE_WRAPPER_OPEN_PREFIX.startsWith(trimmedStart.toLowerCase());
  }
  return VALUE_WRAPPER_OPEN_RE.test(trimmedStart);
}

function stripLayoutNewlines(raw: string): string {
  const afterOpen = raw.startsWith("\n") ? raw.slice(1) : raw;
  return afterOpen.endsWith("\n") ? afterOpen.slice(0, -1) : afterOpen;
}

/**
 * Normalizes a completed parameter value. Values are raw text, as the model
 * wrote them (the native Qwen3-Coder format writes values raw), with one
 * exception: a string value the model XML-escaped as a whole (`i &lt;= 10`)
 * is decoded (see decodeQwen3CoderParamValueText; text parsed as JSON stays
 * raw). Otherwise CDATA sections are unwrapped to their literal content. A
 * value holding a CDATA section holds a `<`, so it is never decoded, and
 * decoded text is not unwrapped again.
 *
 * Whitespace follows the Qwen3-Coder convention (vLLM's qwen3_coder parser):
 * exactly one newline right after the open tag and one right before the
 * close tag are layout and are removed; every other character is kept, so a
 * first-line indent and a trailing newline survive. Schema coercion trims
 * non-string types. A `<value>…</value>` wrapper around the whole value
 * (seen live) is removed.
 */
export function normalizeParamValue(
  raw: string,
  kind: Qwen3CoderParamValueKind
): string {
  const value = stripLayoutNewlines(raw);
  const valueWrapper = VALUE_ELEMENT_WRAPPER_RE.exec(value.trim());
  const text = valueWrapper ? (valueWrapper[1] ?? "").trim() : value;
  if (kind !== "json") {
    // Holds no `<` when it differs from `text`, so there is no CDATA section
    // in it to unwrap.
    const decoded = decodeQwen3CoderParamValueText(kind, text);
    if (decoded !== text) {
      return decoded;
    }
  }
  return unwrapCdataSections(text);
}

/**
 * For a parameter value still streaming in, returns the prefix the final
 * string value is sure to start with, or `null` when progress must wait
 * (empty/whitespace so far, a potential `<value>…</value>` wrapper, or a
 * parameter whose final JSON representation may not be a string).
 */
export function normalizePartialParamValue(
  raw: string,
  kind: Qwen3CoderParamValueKind
): string | null {
  const value = stripLayoutNewlines(raw);
  if (mayHaveValueElementWrapper(value)) {
    return null;
  }
  const prefix = stableQwen3CoderParamValuePrefix(value, kind);
  if (prefix === null) {
    return null;
  }
  const lastCdataOpen = prefix.lastIndexOf("<![CDATA[");
  const settled =
    lastCdataOpen !== -1 &&
    prefix.indexOf("]]>", lastCdataOpen + "<![CDATA[".length) === -1
      ? prefix.slice(0, lastCdataOpen)
      : prefix;
  return unwrapCdataSections(settled);
}

/**
 * Normalizes markup text that names something (a tool or parameter name
 * written as element text): trimmed, CDATA-unwrapped and entity-decoded.
 */
export function normalizeXmlTextValue(raw: string): string {
  let out = raw.trim();
  if (out.startsWith("<![CDATA[") && out.endsWith("]]>")) {
    out = out.slice("<![CDATA[".length, -"]]>".length).trim();
  }
  const valueWrapper = VALUE_ELEMENT_WRAPPER_RE.exec(out);
  if (valueWrapper) {
    out = (valueWrapper[1] ?? "").trim();
  }
  return unescapeXml(out);
}

export function getOpeningTag(xml: string): string | null {
  const gt = xml.indexOf(">");
  if (gt === -1) {
    return null;
  }
  return xml.slice(0, gt + 1);
}

export function getAttributeValue(
  openTag: string,
  attrName: string
): string | null {
  let re = attrValueRegExpCache.get(attrName);
  if (!re) {
    re = new RegExp(
      `(?:^|[\\s<])${escapeRegExp(attrName)}\\s*=\\s*(["'])([\\s\\S]*?)\\1`,
      "i"
    );
    attrValueRegExpCache.set(attrName, re);
  }
  const match = re.exec(openTag);
  if (!match) {
    return null;
  }
  return unescapeXml(match[2] ?? "").trim();
}

export function getShorthandValue(openTag: string): string | null {
  const match = CALL_SHORTHAND_VALUE_RE.exec(openTag);
  if (!match) {
    return null;
  }
  const value = match[2] ?? match[3] ?? match[4];
  if (!value) {
    return null;
  }
  const normalized = unescapeXml(value).trim();
  return normalized.length > 0 ? normalized : null;
}

/**
 * Best-effort tool-name salvage regex covering every inner call-tag shape the
 * parser itself accepts in parseSingleFunctionCallXml / parseCallContent.
 */
const QWEN3CODER_TOOL_NAME_SALVAGE_REGEX =
  /<\s*(?:function|call|tool|invoke)(?:\s*=\s*"([^"]+)"|\s*=\s*'([^']+)'|\s*=\s*([^\s>/]+)|(?:\s+[^>]*?)?\s+name\s*=\s*"([^"]+)"|(?:\s+[^>]*?)?\s+name\s*=\s*'([^']+)')|<\s*(?:name|tool_name)\b[^>]*>([\s\S]*?)<\s*\/\s*(?:name|tool_name)\s*>/i;

/**
 * @internal exported only so unit tests can exhaustively verify the salvage
 * shape coverage. Not part of the public API.
 */
export function extractQwen3CoderToolNameFromMarkup(
  markup: string
): string | undefined {
  const match = markup.match(QWEN3CODER_TOOL_NAME_SALVAGE_REGEX);
  if (!match) {
    return;
  }
  const name =
    match[1] ?? match[2] ?? match[3] ?? match[4] ?? match[5] ?? match[6];
  if (!name) {
    return;
  }
  const trimmed =
    match[6] === undefined
      ? unescapeXml(name).trim()
      : normalizeXmlTextValue(name);
  return trimmed.length > 0 ? trimmed : undefined;
}
