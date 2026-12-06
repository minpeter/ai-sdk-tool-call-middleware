/**
 * A tolerant scan of the top-level elements in a tool-call body.
 *
 * It reads the body the way the schema-aware parser does: an element named
 * after a string-typed property holds raw text up to its first closing tag
 * (CDATA sections are skipped), any other element nests, and a `<` that
 * cannot start a tag (`a < b`, `<3`, `<|x|>`) is text.
 */

import {
  decodeXmlTextEntities,
  isXmlAngleEscapedText,
} from "../../shared/xml-escape";
import { xmlNameEndAt } from "../../shared/xml-name";

interface TopLevelElement {
  /** Whether the element's closing tag (or `/>`) was found. */
  closed: boolean;
  /** Offset of the closing tag, or the end of the text when unclosed. */
  contentEnd: number;
  contentStart: number;
  /** Offset after the closing tag, or the end of the text when unclosed. */
  end: number;
  /** Parsed value when the element holds only a JSON array or object. */
  json?: unknown;
  name: string;
  start: number;
}

export interface TopLevelScan {
  elements: TopLevelElement[];
  /** Whether non-whitespace text appears between top-level elements. */
  hasText: boolean;
  /**
   * What follows the last complete element: nothing but whitespace, an
   * element that is still open, a tag cut off before its `>`, or other text.
   */
  trailing: "none" | "open-element" | "partial-tag" | "text";
}

export interface TopLevelScanOptions {
  /** Top-level names whose content is tried as JSON (array or object). */
  jsonNames?: ReadonlySet<string>;
  /** Optional instrumentation hook called per JSON-container scan character. */
  onJsonScanStep?: () => void;
  /** Names of string-typed properties: their content is raw text. */
  rawTextNames: ReadonlySet<string>;
}

const CDATA_OPEN = "<![CDATA[";
const CDATA_CLOSE = "]]>";
const WHITESPACE_REGEX = /\s/;
const TAG_NAME_BOUNDARY_REGEX = /[\s/>]/;

type OpenTag =
  | { kind: "tag"; name: string; end: number; selfClosing: boolean }
  | { kind: "partial" }
  | { kind: "text" };

/** Reads `<name ...>` at `lt`: a tag, a tag cut off by the end, or text. */
function readOpenTag(xml: string, lt: number): OpenTag {
  const nameEnd = xmlNameEndAt(xml, lt + 1);
  if (nameEnd === lt + 1) {
    return { kind: "text" };
  }
  if (nameEnd >= xml.length) {
    return { kind: "partial" };
  }
  if (!TAG_NAME_BOUNDARY_REGEX.test(xml[nameEnd])) {
    return { kind: "text" };
  }
  // Scan only up to the next `<`: a tag cannot hold one before its `>`.
  let gt = nameEnd;
  while (gt < xml.length && xml[gt] !== ">" && xml[gt] !== "<") {
    gt += 1;
  }
  if (gt >= xml.length) {
    return { kind: "partial" };
  }
  if (xml[gt] === "<") {
    return { kind: "text" };
  }
  let before = gt - 1;
  while (before > nameEnd && WHITESPACE_REGEX.test(xml[before])) {
    before -= 1;
  }
  return {
    kind: "tag",
    name: xml.slice(lt + 1, nameEnd),
    end: gt + 1,
    selfClosing: xml[before] === "/",
  };
}

/**
 * `</\s*name\s*>` at `lt` (the parser reads `</ name>` as a closing tag
 * too): the offset after it, or -1.
 */
function closingTagEndAt(xml: string, lt: number, name: string): number {
  if (!xml.startsWith("</", lt)) {
    return -1;
  }
  const nameStart = skipWhitespace(xml, lt + 2);
  if (!xml.startsWith(name, nameStart)) {
    return -1;
  }
  const i = skipWhitespace(xml, nameStart + name.length);
  return xml[i] === ">" ? i + 1 : -1;
}

/**
 * The `>` that ends a closing tag whose name starts at `from`; "text" when
 * another `<` comes first (`</a <b>`: not a tag, as in readOpenTag), or
 * "partial" when the text ends first.
 */
function closingTagGtAt(
  xml: string,
  from: number
): number | "text" | "partial" {
  let gt = from;
  while (gt < xml.length && xml[gt] !== ">" && xml[gt] !== "<") {
    gt += 1;
  }
  if (gt >= xml.length) {
    return "partial";
  }
  return xml[gt] === "<" ? "text" : gt;
}

/** End of the CDATA section at `lt`, or -1 when it never closes. */
function cdataEndAt(xml: string, lt: number): number {
  const close = xml.indexOf(CDATA_CLOSE, lt + CDATA_OPEN.length);
  return close === -1 ? -1 : close + CDATA_CLOSE.length;
}

/** First `</name>` of a raw-text element outside CDATA sections. */
function findRawTextClose(
  xml: string,
  from: number,
  name: string
): { contentEnd: number; end: number } | null {
  let pos = from;
  while (pos < xml.length) {
    const lt = xml.indexOf("<", pos);
    if (lt === -1) {
      return null;
    }
    if (xml.startsWith(CDATA_OPEN, lt)) {
      const end = cdataEndAt(xml, lt);
      if (end === -1) {
        return null;
      }
      pos = end;
      continue;
    }
    const end = closingTagEndAt(xml, lt, name);
    if (end !== -1) {
      return { contentEnd: lt, end };
    }
    pos = lt + 1;
  }
  return null;
}

function skipWhitespace(xml: string, from: number): number {
  let i = from;
  while (i < xml.length && WHITESPACE_REGEX.test(xml[i])) {
    i += 1;
  }
  return i;
}

/** Index of the closing `"` of a JSON string starting at `quoteIndex`, or `-1`. */
function jsonStringEnd(
  xml: string,
  quoteIndex: number,
  onStep?: () => void
): number {
  for (let i = quoteIndex + 1; i < xml.length; i += 1) {
    onStep?.();
    const code = xml.charCodeAt(i);
    if (code < 0x20) {
      // Raw unescaped control chars are invalid inside JSON strings.
      return -1;
    }
    if (code === 0x5c) {
      i += 1;
    } else if (code === 0x22) {
      return i;
    }
  }
  return -1;
}

/** End of the JSON array or object starting at `start` (string-aware). */
function jsonValueEnd(xml: string, start: number, onStep?: () => void): number {
  let depth = 0;
  for (let i = start; i < xml.length; i += 1) {
    onStep?.();
    const ch = xml[i];
    if (ch === '"') {
      const end = jsonStringEnd(xml, i, onStep);
      if (end === -1) {
        return -1;
      }
      i = end;
      continue;
    }
    if (ch === "<" || ch === "\\") {
      // `<` and `\` are never valid outside a JSON string; aborting here
      // guarantees O(N) scan work on repeated unclosed `<edits>[</edits>` and
      // quote-parity-flipping `<edits>[\"</edits>` inputs.
      return -1;
    }
    if (ch === "[" || ch === "{") {
      depth += 1;
    } else if (ch === "]" || ch === "}") {
      depth -= 1;
      if (depth === 0) {
        return i + 1;
      }
    }
  }
  return -1;
}

function decodeJsonArrayItems(items: unknown[], stack: unknown[]): void {
  for (let i = 0; i < items.length; i += 1) {
    const item = items[i];
    if (typeof item === "string") {
      items[i] = decodeXmlTextEntities(item);
    } else if (typeof item === "object" && item !== null) {
      stack.push(item);
    }
  }
}

function decodeJsonRecordValues(
  record: Record<string, unknown>,
  stack: unknown[]
): void {
  for (const key of Object.keys(record)) {
    const item = record[key];
    if (typeof item === "string") {
      const decoded = decodeXmlTextEntities(item);
      if (decoded !== item) {
        Object.defineProperty(record, key, {
          configurable: true,
          enumerable: true,
          value: decoded,
          writable: true,
        });
      }
    } else if (typeof item === "object" && item !== null) {
      stack.push(item);
    }
  }
}

function decodeXmlTextEntitiesInJsonValue(value: unknown): unknown {
  if (typeof value === "string") {
    return decodeXmlTextEntities(value);
  }
  if (typeof value !== "object" || value === null) {
    return value;
  }
  const stack: unknown[] = [value];
  while (stack.length > 0) {
    const current = stack.pop();
    if (Array.isArray(current)) {
      decodeJsonArrayItems(current, stack);
    } else if (typeof current === "object" && current !== null) {
      decodeJsonRecordValues(current as Record<string, unknown>, stack);
    }
  }
  return value;
}

/**
 * The element's JSON content when it is a JSON array or object and nothing
 * else (besides whitespace) before the closing tag.
 */
function readJsonContent(
  xml: string,
  contentStart: number,
  name: string,
  onStep?: () => void
): { json: unknown; contentEnd: number; end: number } | null {
  const jsonStart = skipWhitespace(xml, contentStart);
  const first = xml[jsonStart];
  if (first !== "[" && first !== "{") {
    return null;
  }
  const jsonEnd = jsonValueEnd(xml, jsonStart, onStep);
  if (jsonEnd === -1) {
    return null;
  }
  const closeStart = skipWhitespace(xml, jsonEnd);
  const end = closingTagEndAt(xml, closeStart, name);
  if (end === -1) {
    return null;
  }
  const rawJson = xml.slice(jsonStart, jsonEnd);
  try {
    const parsed: unknown = JSON.parse(rawJson);
    return {
      json: isXmlAngleEscapedText(rawJson)
        ? decodeXmlTextEntitiesInJsonValue(parsed)
        : parsed,
      contentEnd: closeStart,
      end,
    };
  } catch {
    return null;
  }
}

type ElementScanStep =
  | { kind: "closed"; contentEnd: number; end: number }
  | { kind: "unclosed" }
  | { kind: "next"; pos: number };

/** A closing tag at `lt`: pops the stack to its name when it is open. */
function closingTagStep(
  xml: string,
  lt: number,
  stack: string[]
): ElementScanStep {
  const nameStart = skipWhitespace(xml, lt + 2);
  const closeName = xml.slice(nameStart, xmlNameEndAt(xml, nameStart));
  const gt = closingTagGtAt(xml, nameStart);
  if (gt === "partial") {
    return { kind: "unclosed" };
  }
  if (gt === "text") {
    return { kind: "next", pos: lt + 1 };
  }
  const index = stack.lastIndexOf(closeName);
  if (index !== -1) {
    stack.length = index;
    if (stack.length === 0) {
      return { kind: "closed", contentEnd: lt, end: gt + 1 };
    }
  }
  return { kind: "next", pos: gt + 1 };
}

/** One markup construct at `lt` inside a nesting element. */
function elementScanStep(
  xml: string,
  lt: number,
  stack: string[],
  rawTextNames: ReadonlySet<string>
): ElementScanStep {
  if (xml.startsWith(CDATA_OPEN, lt)) {
    const end = cdataEndAt(xml, lt);
    return end === -1 ? { kind: "unclosed" } : { kind: "next", pos: end };
  }
  if (xml[lt + 1] === "/") {
    return closingTagStep(xml, lt, stack);
  }
  const tag = readOpenTag(xml, lt);
  if (tag.kind === "partial") {
    return { kind: "unclosed" };
  }
  if (tag.kind === "text") {
    return { kind: "next", pos: lt + 1 };
  }
  if (tag.selfClosing) {
    return { kind: "next", pos: tag.end };
  }
  if (rawTextNames.has(tag.name)) {
    const close = findRawTextClose(xml, tag.end, tag.name);
    return close ? { kind: "next", pos: close.end } : { kind: "unclosed" };
  }
  stack.push(tag.name);
  return { kind: "next", pos: tag.end };
}

/** Closing tag of a nesting element; unmatched closing tags are skipped. */
function findElementClose(
  xml: string,
  from: number,
  name: string,
  rawTextNames: ReadonlySet<string>
): { contentEnd: number; end: number } | null {
  const stack = [name];
  let pos = from;
  while (pos < xml.length) {
    const lt = xml.indexOf("<", pos);
    if (lt === -1) {
      return null;
    }
    const step = elementScanStep(xml, lt, stack, rawTextNames);
    if (step.kind === "closed") {
      return { contentEnd: step.contentEnd, end: step.end };
    }
    if (step.kind === "unclosed") {
      return null;
    }
    ({ pos } = step);
  }
  return null;
}

function readElement(
  xml: string,
  start: number,
  tag: { name: string; end: number; selfClosing: boolean },
  options: TopLevelScanOptions
): TopLevelElement {
  const base = { name: tag.name, start, contentStart: tag.end };
  if (tag.selfClosing) {
    return { ...base, closed: true, contentEnd: tag.end, end: tag.end };
  }
  if (options.rawTextNames.has(tag.name)) {
    const close = findRawTextClose(xml, tag.end, tag.name);
    return close
      ? { ...base, closed: true, ...close }
      : { ...base, closed: false, contentEnd: xml.length, end: xml.length };
  }
  if (options.jsonNames?.has(tag.name)) {
    const json = readJsonContent(
      xml,
      tag.end,
      tag.name,
      options.onJsonScanStep
    );
    if (json) {
      return { ...base, closed: true, ...json };
    }
  }
  const close = findElementClose(xml, tag.end, tag.name, options.rawTextNames);
  return close
    ? { ...base, closed: true, ...close }
    : { ...base, closed: false, contentEnd: xml.length, end: xml.length };
}

type TopLevelStep =
  | { kind: "element"; element: TopLevelElement }
  | { kind: "text"; pos: number }
  | { kind: "stop"; trailing: TopLevelScan["trailing"]; hasText: boolean };

/** One markup construct at `lt` at the top level. */
function topLevelStep(
  xml: string,
  lt: number,
  options: TopLevelScanOptions
): TopLevelStep {
  if (xml.startsWith(CDATA_OPEN, lt)) {
    const end = cdataEndAt(xml, lt);
    return end === -1
      ? { kind: "stop", trailing: "text", hasText: true }
      : { kind: "text", pos: end };
  }
  if (xml[lt + 1] === "/") {
    // A stray closing tag at the top level is text.
    const gt = closingTagGtAt(xml, lt + 2);
    if (gt === "partial") {
      return { kind: "stop", trailing: "partial-tag", hasText: false };
    }
    return { kind: "text", pos: gt === "text" ? lt + 1 : gt + 1 };
  }
  const tag = readOpenTag(xml, lt);
  if (tag.kind === "partial") {
    return { kind: "stop", trailing: "partial-tag", hasText: false };
  }
  if (tag.kind === "text") {
    return { kind: "text", pos: lt + 1 };
  }
  return { kind: "element", element: readElement(xml, lt, tag, options) };
}

export function scanTopLevelElements(
  xml: string,
  options: TopLevelScanOptions
): TopLevelScan {
  const elements: TopLevelElement[] = [];
  let pos = 0;
  let hasText = false;
  let trailing: TopLevelScan["trailing"] = "none";
  while (pos < xml.length) {
    const lt = xml.indexOf("<", pos);
    if (xml.slice(pos, lt === -1 ? xml.length : lt).trim().length > 0) {
      hasText = true;
      trailing = "text";
    }
    if (lt === -1) {
      break;
    }
    const step = topLevelStep(xml, lt, options);
    if (step.kind === "stop") {
      hasText ||= step.hasText;
      ({ trailing } = step);
      break;
    }
    if (step.kind === "text") {
      hasText = true;
      trailing = "text";
      ({ pos } = step);
      continue;
    }
    elements.push(step.element);
    if (!step.element.closed) {
      trailing = "open-element";
      break;
    }
    trailing = "none";
    pos = step.element.end;
  }
  return { elements, hasText, trailing };
}
