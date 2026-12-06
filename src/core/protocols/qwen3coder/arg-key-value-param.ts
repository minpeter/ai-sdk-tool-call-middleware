import { XML_NAME_SOURCE } from "../../../shared/xml-name";
import { isTagBoundaryChar, skipAsciiWhitespace } from "./call-syntax";
import type { Qwen3CoderToolParserParamTagParseResult } from "./param-tag-primitives";
import {
  findClosingTagEnd,
  findTagEndIndex,
  findUnclosedParamBoundaryIndex,
  normalizeParamValue,
  normalizePartialParamValue,
  normalizeXmlTextValue,
} from "./param-tag-primitives";
import type { Qwen3CoderParamValueKindOf } from "./value-decoding";

const MAX_ARG_KEY_PARAM_IDENTIFIER_LENGTH = 256;
const ARG_KEY_PARAM_IDENTIFIER_RE = new RegExp(`^${XML_NAME_SOURCE}$`, "u");
const ARG_VALUE_TAG_NAME = "arg_value";

function matchArgValueOpenTag(
  text: string,
  lowerText: string,
  startIndex: number,
  allowEndOfString: boolean
):
  | { kind: "match"; openEnd: number; selfClosing: boolean }
  | { kind: "partial"; truncated?: true }
  | null {
  if (lowerText[startIndex] !== "<") {
    return null;
  }

  let i = skipAsciiWhitespace(lowerText, startIndex + 1);
  if (i >= lowerText.length) {
    return allowEndOfString
      ? { kind: "partial", truncated: true }
      : { kind: "partial" };
  }

  const remaining = lowerText.slice(i);
  if (
    remaining.length < ARG_VALUE_TAG_NAME.length &&
    ARG_VALUE_TAG_NAME.startsWith(remaining)
  ) {
    return allowEndOfString
      ? { kind: "partial", truncated: true }
      : { kind: "partial" };
  }

  if (!lowerText.startsWith(ARG_VALUE_TAG_NAME, i)) {
    return null;
  }

  i += ARG_VALUE_TAG_NAME.length;
  const boundary = lowerText[i] ?? "";
  if (boundary && !isTagBoundaryChar(boundary)) {
    return null;
  }

  const openEnd = findTagEndIndex(text, startIndex);
  if (openEnd == null) {
    return allowEndOfString
      ? { kind: "partial", truncated: true }
      : { kind: "partial" };
  }

  const openTag = text.slice(startIndex, openEnd + 1);
  return {
    kind: "match",
    openEnd,
    selfClosing: openTag.trimEnd().endsWith("/>"),
  };
}

function parseUnclosedArgValue(options: {
  text: string;
  lowerText: string;
  startIndex: number;
  valueOpenEnd: number;
  paramName: string;
  allowEndOfString: boolean;
  callEndTagNameLower?: string | null;
  schemaParamNames?: Map<string, string> | null;
  valueKindOf: Qwen3CoderParamValueKindOf;
}): Qwen3CoderToolParserParamTagParseResult {
  const valueStart = options.valueOpenEnd + 1;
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
      openEnd: options.valueOpenEnd,
      ...(partialValue === null
        ? {}
        : { name: options.paramName, value: partialValue }),
    };
  }

  const boundaryIndex = findUnclosedParamBoundaryIndex(
    options.lowerText,
    valueStart,
    options.callEndTagNameLower ?? null,
    true,
    options.schemaParamNames
  );
  if (boundaryIndex == null) {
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

/**
 * Parses a GLM-style `<arg_key>NAME</arg_key><arg_value>VALUE</arg_value>`
 * parameter pair when a model slips into GLM argument tags inside a
 * Qwen3-Coder / K-EXAONE-2 tool call. Only invoked when `arg_key` is not
 * itself a declared schema property of the tool.
 */
export function parseQwen3CoderArgKeyValueParamTag(options: {
  text: string;
  lowerText: string;
  startIndex: number;
  openEnd: number;
  selfClosing: boolean;
  allowEndOfString: boolean;
  callEndTagNameLower?: string | null;
  schemaParamNames?: Map<string, string> | null;
  valueKindOf: Qwen3CoderParamValueKindOf;
}): Qwen3CoderToolParserParamTagParseResult | null {
  const { text, lowerText, startIndex, openEnd } = options;
  if (options.selfClosing) {
    return { kind: "skip", start: startIndex, end: openEnd + 1 };
  }

  const keyClose = findClosingTagEnd(lowerText, openEnd + 1, "arg_key");
  if (!keyClose) {
    if (!options.allowEndOfString) {
      return { kind: "partial", start: startIndex, openEnd };
    }
    const boundaryIndex = findUnclosedParamBoundaryIndex(
      lowerText,
      openEnd + 1,
      options.callEndTagNameLower ?? null,
      true,
      options.schemaParamNames
    );
    return boundaryIndex == null
      ? { kind: "partial", start: startIndex, openEnd, truncated: true }
      : null;
  }

  const paramName = normalizeXmlTextValue(
    text.slice(openEnd + 1, keyClose.start)
  );
  if (
    Array.from(paramName).length > MAX_ARG_KEY_PARAM_IDENTIFIER_LENGTH ||
    !ARG_KEY_PARAM_IDENTIFIER_RE.test(paramName)
  ) {
    return null;
  }

  const afterKey = skipAsciiWhitespace(lowerText, keyClose.end);
  if (afterKey >= lowerText.length) {
    return options.allowEndOfString
      ? { kind: "partial", start: startIndex, openEnd, truncated: true }
      : { kind: "partial", start: startIndex, openEnd };
  }

  const valueOpen = matchArgValueOpenTag(
    text,
    lowerText,
    afterKey,
    options.allowEndOfString
  );
  if (!valueOpen) {
    return null;
  }
  if (valueOpen.kind === "partial") {
    return {
      kind: "partial",
      start: startIndex,
      openEnd,
      ...(valueOpen.truncated ? { truncated: true } : {}),
    };
  }
  if (valueOpen.selfClosing) {
    return {
      kind: "match",
      start: startIndex,
      end: valueOpen.openEnd + 1,
      name: paramName,
      value: "",
    };
  }

  const valueClose = findClosingTagEnd(
    lowerText,
    valueOpen.openEnd + 1,
    ARG_VALUE_TAG_NAME
  );
  if (!valueClose) {
    return parseUnclosedArgValue({
      text,
      lowerText,
      startIndex,
      valueOpenEnd: valueOpen.openEnd,
      paramName,
      allowEndOfString: options.allowEndOfString,
      callEndTagNameLower: options.callEndTagNameLower,
      schemaParamNames: options.schemaParamNames,
      valueKindOf: options.valueKindOf,
    });
  }

  const rawValue = text.slice(valueOpen.openEnd + 1, valueClose.start);
  return {
    kind: "match",
    start: startIndex,
    end: valueClose.end,
    name: paramName,
    value: rawValue
      ? normalizeParamValue(rawValue, options.valueKindOf(paramName))
      : "",
  };
}
