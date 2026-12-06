import { escapeRegExp } from "../../shared/regex";
import { decodeIfFullyXmlEscaped } from "../../shared/xml-escape";

/**
 * Writes a tool call the way the morph-xml parser reads it back, so a call
 * rendered into history (or an input example) round-trips to the same input.
 *
 * - Strings are written raw, as a model would write them: no entity escaping.
 *   A string that would end its element early or open a same-named one (its
 *   own tag, an enclosing tag or the tool tag), that holds CDATA markers, or
 *   that the parser would decode as fully XML-escaped (`Tom &amp; Jerry`), is
 *   wrapped in one CDATA section instead, with `]]>` split across two
 *   sections.
 * - `null` is a literal `null`; numbers and booleans are written as text.
 * - Arrays wrap each item in `<item>`; an empty array or object is an empty
 *   element.
 */

const ITEM_TAG = "item";
const INDENT = "  ";
const CDATA_OPEN = "<![CDATA[";
const CDATA_CLOSE = "]]>";
const XML_DECLARATION_OPEN_REGEX = /<![A-Z]/;
const EDGE_WHITESPACE_REGEX = /^\s|\s$/;

function tagPattern(names: readonly string[]): RegExp {
  const alternatives = [...new Set(names)].map(escapeRegExp).join("|");
  return new RegExp(`</?\\s*(?:${alternatives})(?=[\\s/>]|$)`);
}

function wrapInCdata(value: string): string {
  return `${CDATA_OPEN}${value.replaceAll(CDATA_CLOSE, `]]${CDATA_CLOSE}${CDATA_OPEN}>`)}${CDATA_CLOSE}`;
}

function needsCdata(
  value: string,
  enclosingTags: readonly string[],
  isArrayItem: boolean
): boolean {
  if (
    value.includes(CDATA_OPEN) ||
    value.includes(CDATA_CLOSE) ||
    value.includes("<!--") ||
    XML_DECLARATION_OPEN_REGEX.test(value) ||
    value.includes("<?")
  ) {
    return true;
  }
  // The parser decodes a value that holds entities and no bare `<` or `&`;
  // CDATA keeps such a literal value as written.
  if (decodeIfFullyXmlEscaped(value) !== value) {
    return true;
  }
  if (isArrayItem) {
    // Array items are read as element text, which is trimmed and parsed as
    // markup, so any `<` or edge whitespace needs protecting.
    return value.includes("<") || EDGE_WHITESPACE_REGEX.test(value);
  }
  return value.includes("<") && tagPattern(enclosingTags).test(value);
}

function formatStringValue(
  value: string,
  enclosingTags: readonly string[],
  isArrayItem: boolean
): string {
  return needsCdata(value, enclosingTags, isArrayItem)
    ? wrapInCdata(value)
    : value;
}

function formatElement(
  name: string,
  value: unknown,
  depth: number,
  enclosingTags: readonly string[]
): string {
  const indent = INDENT.repeat(depth);
  const tags = [...enclosingTags, name];

  if (value === null) {
    return `${indent}<${name}>null</${name}>\n`;
  }
  if (typeof value === "string") {
    const text = formatStringValue(value, tags, name === ITEM_TAG);
    return `${indent}<${name}>${text}</${name}>\n`;
  }
  if (Array.isArray(value)) {
    if (value.length === 0) {
      return `${indent}<${name}></${name}>\n`;
    }
    const items = value
      .map((item) =>
        formatElement(
          ITEM_TAG,
          item === undefined ? null : item,
          depth + 1,
          tags
        )
      )
      .join("");
    return `${indent}<${name}>\n${items}${indent}</${name}>\n`;
  }
  if (typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>).filter(
      ([, child]) => child !== undefined
    );
    if (entries.length === 0) {
      return `${indent}<${name}></${name}>\n`;
    }
    const children = entries
      .map(([key, child]) => formatElement(key, child, depth + 1, tags))
      .join("");
    return `${indent}<${name}>\n${children}${indent}</${name}>\n`;
  }
  return `${indent}<${name}>${String(value)}</${name}>\n`;
}

/** The morph-xml text for a call of `toolName` with `args`. */
export function formatMorphXmlToolCall(
  toolName: string,
  args: unknown
): string {
  if (
    args === undefined ||
    (args !== null &&
      typeof args === "object" &&
      !Array.isArray(args) &&
      Object.keys(args).length === 0)
  ) {
    return `<${toolName}/>`;
  }
  return formatElement(toolName, args, 0, []).trimEnd();
}
