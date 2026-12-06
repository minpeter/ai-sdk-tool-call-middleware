import { escapeRegExp } from "../../../shared/regex";
import { unescapeXml } from "../../../shared/xml-escape";
import {
  isAsciiWhitespace,
  QWEN3CODER_TOOL_PARSER_PARAM_TAG_NAMES,
  skipAsciiWhitespace,
} from "./call-syntax";
import {
  findClosingTagEnd,
  findTagEndIndex,
  findUnclosedParamBoundaryIndex,
  getAttributeValue,
  normalizeParamValue,
  normalizePartialParamValue,
  normalizeXmlTextValue,
  parseShorthandValue,
} from "./param-tag-primitives";
import type { Qwen3CoderParamValueKindOf } from "./value-decoding";
import { untypedParamValueKind } from "./value-decoding";

/**
 * Parse result for one parameter tag. With `allowEndOfString`, `truncated`
 * marks a parameter the text ends inside of: its value runs to the end with
 * no close tag and no structural boundary, its open tag never ends, or (for
 * a nameless `<parameter>NAME</parameter>value` tag) its name never closes.
 * Callers that know the text is the end of the model output drop such calls.
 * `lowerText` must be a CDATA-masked lowercase copy of `text`.
 */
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

function parseQwen3CoderToolParserParamName(
  openTag: string,
  tagNameLower: string
): string | null {
  const shorthand = parseShorthandValue(openTag, tagNameLower);
  if (shorthand != null) {
    return unescapeXml(shorthand);
  }

  return getAttributeValue(openTag, "name");
}

function parseQwen3CoderToolParserParamTagNameLower(
  lowerText: string,
  startIndex: number,
  schemaParamNames?: Map<string, string> | null
):
  | { kind: "match"; tagNameLower: string; isSchemaParam: boolean }
  | { kind: "partial" }
  | null {
  let i = skipAsciiWhitespace(lowerText, startIndex + 1);
  if (i >= lowerText.length) {
    return { kind: "partial" };
  }
  if (lowerText[i] === "/") {
    return null;
  }

  const nameStart = i;
  while (i < lowerText.length) {
    const ch = lowerText[i] ?? "";
    if (isAsciiWhitespace(ch) || ch === ">" || ch === "/" || ch === "=") {
      break;
    }
    i += 1;
  }

  const tagNameLower = lowerText.slice(nameStart, i);
  if (QWEN3CODER_TOOL_PARSER_PARAM_TAG_NAMES.has(tagNameLower)) {
    return { kind: "match", tagNameLower, isSchemaParam: false };
  }
  if (schemaParamNames?.has(tagNameLower)) {
    return { kind: "match", tagNameLower, isSchemaParam: true };
  }
  return null;
}

function parseQwen3CoderToolParserUnclosedParamValue(options: {
  text: string;
  lowerText: string;
  startIndex: number;
  openEnd: number;
  paramName: string;
  allowEndOfString: boolean;
  callEndTagNameLower?: string | null;
  schemaParamNames?: Map<string, string> | null;
  valueKindOf: Qwen3CoderParamValueKindOf;
}): Qwen3CoderToolParserParamTagParseResult {
  const valueStart = options.openEnd + 1;
  // While streaming (`allowEndOfString: false`), do not prematurely close an
  // open `<parameter=...>` at a nested `<parameter=...>` or schema-named tag
  // like `<title>` — wait for `</parameter>` or the call's end tag so HTML or
  // nested parameter markup stays intact.
  const boundaryIndex = options.allowEndOfString
    ? findUnclosedParamBoundaryIndex(
        options.lowerText,
        valueStart,
        options.callEndTagNameLower ?? null,
        true,
        options.schemaParamNames
      )
    : null;
  if (boundaryIndex == null) {
    if (!options.allowEndOfString) {
      const rawProgressValue = options.text.slice(valueStart);
      const partialValue = rawProgressValue
        ? normalizePartialParamValue(
            rawProgressValue,
            options.valueKindOf(options.paramName)
          )
        : null;
      return {
        kind: "partial",
        start: options.startIndex,
        openEnd: options.openEnd,
        ...(partialValue === null
          ? {}
          : { name: options.paramName, value: partialValue }),
      };
    }

    const rawValue = options.text.slice(valueStart);
    return {
      kind: "match",
      start: options.startIndex,
      end: options.text.length,
      name: options.paramName,
      value: rawValue
        ? normalizeParamValue(rawValue, options.valueKindOf(options.paramName))
        : "",
      truncated: true,
    };
  }

  const rawValue = options.text.slice(valueStart, boundaryIndex);
  return {
    kind: "match",
    start: options.startIndex,
    end: boundaryIndex,
    name: options.paramName,
    value: rawValue
      ? normalizeParamValue(rawValue, options.valueKindOf(options.paramName))
      : "",
  };
}

function parseQwen3CoderToolParserSchemaParamTag(options: {
  text: string;
  lowerText: string;
  startIndex: number;
  openEnd: number;
  tagNameLower: string;
  paramName: string;
  selfClosing: boolean;
  allowEndOfString: boolean;
  callEndTagNameLower?: string | null;
  schemaParamNames?: Map<string, string> | null;
  valueKindOf: Qwen3CoderParamValueKindOf;
}): Qwen3CoderToolParserParamTagParseResult {
  const { text, lowerText, startIndex, openEnd, tagNameLower, paramName } =
    options;

  if (options.selfClosing) {
    return {
      kind: "match",
      start: startIndex,
      end: openEnd + 1,
      name: paramName,
      value: "",
    };
  }

  const valueStart = openEnd + 1;
  const close = findClosingTagEnd(lowerText, valueStart, tagNameLower);
  if (close) {
    const rawValue = text.slice(valueStart, close.start);
    return {
      kind: "match",
      start: startIndex,
      end: close.end,
      name: paramName,
      value: rawValue
        ? normalizeParamValue(rawValue, options.valueKindOf(paramName))
        : "",
    };
  }

  return parseQwen3CoderToolParserUnclosedParamValue({
    text,
    lowerText,
    startIndex,
    openEnd,
    paramName,
    allowEndOfString: options.allowEndOfString,
    callEndTagNameLower: options.callEndTagNameLower,
    schemaParamNames: options.schemaParamNames,
    valueKindOf: options.valueKindOf,
  });
}

const NAMELESS_PARAM_IDENTIFIER_RE = /^[A-Za-z_][\w.-]{0,255}$/;
const redundantNamelessParamCloseTagCache = new Map<string, RegExp>();

function stripRedundantNamelessParamValueClose(options: {
  rawValue: string;
  paramName: string;
  tagNameLower: string;
  schemaParamNames?: Map<string, string> | null;
}): string {
  if (!options.schemaParamNames?.has(options.paramName.toLowerCase())) {
    return options.rawValue;
  }

  let closeAtEnd = redundantNamelessParamCloseTagCache.get(
    options.tagNameLower
  );
  if (!closeAtEnd) {
    closeAtEnd = new RegExp(
      `<\\s*\\/\\s*${escapeRegExp(options.tagNameLower)}\\s*>\\s*$`,
      "i"
    );
    redundantNamelessParamCloseTagCache.set(options.tagNameLower, closeAtEnd);
  }

  const match = closeAtEnd.exec(options.rawValue);
  if (!match || match.index === undefined) {
    return options.rawValue;
  }
  return options.rawValue.slice(0, match.index);
}

function isSchemaBackedNamelessParam(
  paramName: string,
  schemaParamNames?: Map<string, string> | null
): boolean {
  return schemaParamNames?.has(paramName.toLowerCase()) === true;
}

/**
 * A nameless `<parameter>` whose `</parameter>` never comes. In final text
 * with nothing structural after it, the text ends inside this parameter
 * (`<parameter>cont`), like an unclosed value; otherwise it is a stray tag
 * and is ignored.
 */
function parseUnclosedNamelessParamName(options: {
  lowerText: string;
  startIndex: number;
  openEnd: number;
  allowEndOfString: boolean;
  callEndTagNameLower?: string | null;
  schemaParamNames?: Map<string, string> | null;
}): Qwen3CoderToolParserParamTagParseResult | null {
  const { startIndex, openEnd } = options;
  if (!options.allowEndOfString) {
    return { kind: "partial", start: startIndex, openEnd };
  }
  const boundaryIndex = findUnclosedParamBoundaryIndex(
    options.lowerText,
    openEnd + 1,
    options.callEndTagNameLower ?? null,
    true,
    options.schemaParamNames
  );
  return boundaryIndex == null
    ? { kind: "partial", start: startIndex, openEnd, truncated: true }
    : null;
}

function parseQwen3CoderNamelessParamTag(options: {
  text: string;
  lowerText: string;
  startIndex: number;
  openEnd: number;
  tagNameLower: string;
  allowEndOfString: boolean;
  callEndTagNameLower?: string | null;
  schemaParamNames?: Map<string, string> | null;
  valueKindOf: Qwen3CoderParamValueKindOf;
}): Qwen3CoderToolParserParamTagParseResult | null {
  const { text, lowerText, startIndex, openEnd, tagNameLower } = options;

  const nameStart = openEnd + 1;
  const close = findClosingTagEnd(lowerText, nameStart, tagNameLower);
  if (!close) {
    return parseUnclosedNamelessParamName(options);
  }

  const paramName = normalizeXmlTextValue(text.slice(nameStart, close.start));
  if (!NAMELESS_PARAM_IDENTIFIER_RE.test(paramName)) {
    return null;
  }

  const valueStart = close.end;
  const boundaryIndex = findUnclosedParamBoundaryIndex(
    lowerText,
    valueStart,
    options.callEndTagNameLower ?? null,
    options.allowEndOfString,
    options.schemaParamNames
  );
  if (boundaryIndex == null) {
    if (!options.allowEndOfString) {
      const rawProgressValue = stripRedundantNamelessParamValueClose({
        rawValue: text.slice(valueStart),
        paramName,
        tagNameLower,
        schemaParamNames: options.schemaParamNames,
      });
      const partialValue =
        !isSchemaBackedNamelessParam(paramName, options.schemaParamNames) &&
        rawProgressValue
          ? normalizePartialParamValue(
              rawProgressValue,
              options.valueKindOf(paramName)
            )
          : null;
      return {
        kind: "partial",
        start: startIndex,
        openEnd,
        ...(partialValue === null
          ? {}
          : { name: paramName, value: partialValue }),
      };
    }

    const rawValue = stripRedundantNamelessParamValueClose({
      rawValue: text.slice(valueStart),
      paramName,
      tagNameLower,
      schemaParamNames: options.schemaParamNames,
    });
    return {
      kind: "match",
      start: startIndex,
      end: text.length,
      name: paramName,
      value: rawValue
        ? normalizeParamValue(rawValue, options.valueKindOf(paramName))
        : "",
      truncated: true,
    };
  }

  const rawValue = stripRedundantNamelessParamValueClose({
    rawValue: text.slice(valueStart, boundaryIndex),
    paramName,
    tagNameLower,
    schemaParamNames: options.schemaParamNames,
  });
  return {
    kind: "match",
    start: startIndex,
    end: boundaryIndex,
    name: paramName,
    value: rawValue
      ? normalizeParamValue(rawValue, options.valueKindOf(paramName))
      : "",
  };
}

export interface Qwen3CoderParamTagOptions {
  allowEndOfString?: boolean;
  callEndTagNameLower?: string | null;
  schemaParamNames?: Map<string, string> | null;
  /** How each parameter's value is decoded; untyped when absent. */
  valueKindOf?: Qwen3CoderParamValueKindOf;
}

export function parseQwen3CoderToolParserParamTagAt(
  text: string,
  lowerText: string,
  startIndex: number,
  options?: Qwen3CoderParamTagOptions
): Qwen3CoderToolParserParamTagParseResult | null {
  const valueKindOf = options?.valueKindOf ?? untypedParamValueKind;
  const tagNameParse = parseQwen3CoderToolParserParamTagNameLower(
    lowerText,
    startIndex,
    options?.schemaParamNames
  );
  if (!tagNameParse) {
    return null;
  }
  if (tagNameParse.kind === "partial") {
    return { kind: "partial", start: startIndex, openEnd: null };
  }

  const { tagNameLower } = tagNameParse;

  const openEnd = findTagEndIndex(text, startIndex);
  if (openEnd == null) {
    return {
      kind: "partial",
      start: startIndex,
      openEnd: null,
      ...(options?.allowEndOfString === true ? { truncated: true } : {}),
    };
  }

  const openTag = text.slice(startIndex, openEnd + 1);

  if (tagNameParse.isSchemaParam) {
    return parseQwen3CoderToolParserSchemaParamTag({
      text,
      lowerText,
      startIndex,
      openEnd,
      tagNameLower,
      paramName: options?.schemaParamNames?.get(tagNameLower) ?? tagNameLower,
      selfClosing: openTag.trimEnd().endsWith("/>"),
      allowEndOfString: options?.allowEndOfString === true,
      callEndTagNameLower: options?.callEndTagNameLower,
      schemaParamNames: options?.schemaParamNames,
      valueKindOf,
    });
  }
  const paramNameRaw = parseQwen3CoderToolParserParamName(
    openTag,
    tagNameLower
  );
  const paramName = paramNameRaw?.trim() ?? "";
  const selfClosing = openTag.trimEnd().endsWith("/>");
  if (selfClosing && paramName.length === 0) {
    return {
      kind: "skip",
      start: startIndex,
      end: openEnd + 1,
    };
  }
  if (paramName.length === 0) {
    return parseQwen3CoderNamelessParamTag({
      text,
      lowerText,
      startIndex,
      openEnd,
      tagNameLower,
      allowEndOfString: options?.allowEndOfString === true,
      callEndTagNameLower: options?.callEndTagNameLower,
      schemaParamNames: options?.schemaParamNames,
      valueKindOf,
    });
  }

  if (selfClosing) {
    return {
      kind: "match",
      start: startIndex,
      end: openEnd + 1,
      name: paramName,
      value: "",
    };
  }

  const valueStart = openEnd + 1;
  const close = findClosingTagEnd(lowerText, valueStart, tagNameLower);
  if (!close) {
    return parseQwen3CoderToolParserUnclosedParamValue({
      text,
      lowerText,
      startIndex,
      openEnd,
      paramName,
      allowEndOfString: options?.allowEndOfString === true,
      callEndTagNameLower: options?.callEndTagNameLower,
      schemaParamNames: options?.schemaParamNames,
      valueKindOf,
    });
  }

  const rawValue = text.slice(openEnd + 1, close.start);
  return {
    kind: "match",
    start: startIndex,
    end: close.end,
    name: paramName,
    value: rawValue
      ? normalizeParamValue(rawValue, valueKindOf(paramName))
      : "",
  };
}
