import { unwrapJsonSchema } from "../../schema-coerce";
import { xmlNameEndAt } from "../../shared/xml-name";
import { RXMLDuplicateStringTagError } from "../errors/types";
import { isStringValueSchema } from "../schema/coercion";
import {
  containerType,
  itemSchemaAt,
  objectPropertySchema,
} from "../schema/container-schema";
import {
  countTagOccurrences,
  findAllInnerRanges,
  findFirstTopLevelRange,
} from "../schema/extraction";
import type { ParseOptions } from "./types";

const WHITESPACE_REGEX = /\s/;
const NUMERIC_STRING_REGEX = /^-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?$/;

export function getTopLevelStringProps(s: unknown): Set<string> {
  const set = new Set<string>();
  const unwrapped = unwrapJsonSchema(s);
  if (unwrapped && typeof unwrapped === "object") {
    const props = (unwrapped as Record<string, unknown>).properties as
      | Record<string, unknown>
      | undefined;
    if (props && typeof props === "object") {
      for (const [k, v] of Object.entries(props)) {
        if (isStringValueSchema(v)) {
          set.add(k);
        }
      }
    }
  }
  return set;
}

function tryConvertToNumber(val: unknown): unknown {
  if (typeof val !== "string") {
    return val;
  }
  const trimmed = val.trim();
  if (trimmed === val && NUMERIC_STRING_REGEX.test(trimmed)) {
    const num = Number(trimmed);
    if (Number.isFinite(num)) {
      return num;
    }
  }
  return val;
}

export function processItemValue(item: unknown, textNodeName: string): unknown {
  let currentVal: unknown = item;
  if (item && typeof item === "object" && Object.hasOwn(item, textNodeName)) {
    currentVal = (item as Record<string, unknown>)[textNodeName];
  }
  return tryConvertToNumber(currentVal);
}

export function processItemWrapper(
  itemValue: unknown,
  textNodeName: string
): unknown {
  if (Array.isArray(itemValue)) {
    return itemValue.map((item) => processItemValue(item, textNodeName));
  }
  const trimmed = typeof itemValue === "string" ? itemValue.trim() : itemValue;
  return tryConvertToNumber(trimmed);
}

function skipXmlPrologConstruct(s: string, lt: number): number | null {
  const next = s[lt + 1];
  if (next === "?") {
    const end = s.indexOf("?>", lt + 2);
    return end === -1 ? s.length : end + 2;
  }
  if (next !== "!") {
    return null;
  }
  if (s.startsWith("--", lt + 2)) {
    const end = s.indexOf("-->", lt + 4);
    if (end !== -1) {
      return end + 3;
    }
    const gt = s.indexOf(">", lt + 2);
    return gt === -1 ? s.length : gt + 1;
  }
  if (s.startsWith("[CDATA[", lt + 2)) {
    const end = s.indexOf("]]>", lt + 9);
    return end === -1 ? s.length : end + 3;
  }
  const end = s.indexOf(">", lt + 2);
  return end === -1 ? s.length : end + 1;
}

const ROOT_TAG_END_CHARS = new Set([" ", "\n", "\r", "\t", "/", ">"]);

function findRootTagStart(s: string): { rootName: string; rootStart: number } {
  let i = 0;
  while (i < s.length) {
    const lt = s.indexOf("<", i);
    if (lt === -1) {
      break;
    }
    const skipped = skipXmlPrologConstruct(s, lt);
    if (skipped !== null) {
      i = skipped;
      continue;
    }
    if (s[lt + 1] === "/") {
      break;
    }
    let j = lt + 1;
    while (j < s.length && !ROOT_TAG_END_CHARS.has(s[j] ?? "")) {
      j += 1;
    }
    return { rootStart: lt, rootName: s.slice(lt + 1, j) };
  }
  return { rootStart: -1, rootName: "" };
}

export function unwrapSyntheticRootXml(
  xmlInner: string,
  schema: unknown
): string {
  const s = xmlInner.trim();
  if (!(s.startsWith("<") && s.endsWith(">"))) {
    return s;
  }

  const { rootStart, rootName } = findRootTagStart(s);
  if (!(rootStart === 0 && rootName)) {
    return s;
  }

  const range = findFirstTopLevelRange(s, rootName);
  if (!range) {
    return s;
  }

  let fullEnd = range.end + `</${rootName}>`.length;
  const closeHead = s.indexOf(`</${rootName}`, range.end);
  if (closeHead === range.end) {
    let p = closeHead + 2 + rootName.length;
    while (p < s.length && WHITESPACE_REGEX.test(s[p])) {
      p += 1;
    }
    if (s[p] === ">") {
      fullEnd = p + 1;
    }
  }

  if (fullEnd !== s.length) {
    return s;
  }

  const unwrapped = unwrapJsonSchema(schema);
  const schemaProps =
    unwrapped && typeof unwrapped === "object"
      ? ((unwrapped as Record<string, unknown>).properties as
          | Record<string, unknown>
          | undefined)
      : undefined;

  if (schemaProps && !Object.hasOwn(schemaProps, rootName)) {
    return s.slice(range.start, range.end);
  }
  return s;
}

export function detectDuplicateTopLevelStringTags(
  actualXmlInner: string,
  topLevelStringProps: Set<string>,
  throwDup: boolean,
  onError?: ParseOptions["onError"]
): Set<string> {
  const duplicateKeys = new Set<string>();
  for (const key of topLevelStringProps) {
    const excludeRanges: Array<{ start: number; end: number }> = [];
    for (const other of topLevelStringProps) {
      const range = findFirstTopLevelRange(actualXmlInner, other);
      if (range) {
        excludeRanges.push(range);
      }
    }

    const occurrences = countTagOccurrences(
      actualXmlInner,
      key,
      excludeRanges,
      true
    );

    if (occurrences > 0 && throwDup) {
      throw new RXMLDuplicateStringTagError(
        `Duplicate string tags for <${key}> detected`
      );
    }
    if (occurrences > 0 && !throwDup) {
      duplicateKeys.add(key);
      if (onError) {
        onError(
          `RXML: Duplicate string tags for <${key}> detected; using first occurrence.`,
          { tag: key, occurrences }
        );
      }
    }
  }
  return duplicateKeys;
}

function skipWs(text: string, from: number): number {
  let p = from;
  while (p < text.length && WHITESPACE_REGEX.test(text[p])) {
    p += 1;
  }
  return p;
}

function closingTagEndIfMatches(
  xml: string,
  lt: number,
  tagName: string
): number {
  if (xml[lt + 1] !== "/") {
    return -1;
  }
  const namePos = skipWs(xml, lt + 2);
  if (!xml.startsWith(tagName, namePos)) {
    return -1;
  }
  const gt = skipWs(xml, namePos + tagName.length);
  return xml[gt] === ">" ? gt + 1 : -1;
}

/** Returns next index past CDATA/comment, `-1` if unterminated, or `null` if not special. */
function skipRawSpecialSection(xml: string, lt: number): number | null {
  if (xml.startsWith("<![CDATA[", lt)) {
    const end = xml.indexOf("]]>", lt + 9);
    return end === -1 ? -1 : end + 3;
  }
  if (xml.startsWith("<!--", lt)) {
    const end = xml.indexOf("-->", lt + 4);
    return end === -1 ? -1 : end + 3;
  }
  return null;
}

function findMatchingRawCloseTag(
  xml: string,
  from: number,
  tagName: string
): { contentEnd: number; end: number } | null {
  let depth = 1;
  let fallbackClose: { contentEnd: number; end: number } | null = null;
  let pos = from;
  while (pos < xml.length) {
    const lt = xml.indexOf("<", pos);
    if (lt === -1) {
      return fallbackClose;
    }
    const specialEnd = skipRawSpecialSection(xml, lt);
    if (specialEnd !== null) {
      if (specialEnd === -1) {
        return fallbackClose;
      }
      pos = specialEnd;
      continue;
    }
    const closeEnd = closingTagEndIfMatches(xml, lt, tagName);
    if (closeEnd !== -1) {
      depth -= 1;
      if (depth === 0) {
        return { contentEnd: lt, end: closeEnd };
      }
      fallbackClose = { contentEnd: lt, end: closeEnd };
      pos = closeEnd;
      continue;
    }
    const openTag = readShieldOpenTag(xml, lt);
    if (openTag && openTag.name === tagName) {
      depth += openTag.selfClosing ? 0 : 1;
      pos = openTag.end;
      continue;
    }
    pos = lt + 1;
  }
  return fallbackClose;
}

function findOpenTagGt(xml: string, start: number): number {
  let quote: '"' | "'" | null = null;
  for (let p = start; p < xml.length; p += 1) {
    const ch = xml[p];
    if (quote !== null) {
      if (ch === quote) {
        quote = null;
      }
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (ch === "<") {
      return -1;
    } else if (ch === ">") {
      return p;
    }
  }
  return -1;
}

function readShieldOpenTag(
  xml: string,
  lt: number
): { name: string; end: number; selfClosing: boolean } | null {
  const nameEnd = xmlNameEndAt(xml, lt + 1);
  if (nameEnd === lt + 1) {
    return null;
  }
  const next = xml[nameEnd];
  if (
    next !== ">" &&
    next !== "/" &&
    (next === undefined || !WHITESPACE_REGEX.test(next))
  ) {
    return null;
  }
  const gt = findOpenTagGt(xml, nameEnd);
  if (gt === -1) {
    return null;
  }
  let r = gt - 1;
  while (r >= nameEnd && WHITESPACE_REGEX.test(xml[r])) {
    r -= 1;
  }
  return {
    name: xml.slice(lt + 1, nameEnd),
    end: gt + 1,
    selfClosing: xml[r] === "/",
  };
}

interface SchemaPathFrame {
  arrayIndex: number;
  name: string;
  schema: unknown;
}

function consumeShieldCloseTag(
  xml: string,
  lt: number,
  stack: SchemaPathFrame[]
): number {
  const nameStart = skipWs(xml, lt + 2);
  const nameEnd = xmlNameEndAt(xml, nameStart);
  const closeName = xml.slice(nameStart, nameEnd);
  let p = nameEnd;
  while (p < xml.length && xml[p] !== ">" && xml[p] !== "<") {
    p += 1;
  }
  if (xml[p] !== ">") {
    return lt + 1;
  }
  for (let i = stack.length - 1; i >= 1; i -= 1) {
    if (stack[i]?.name === closeName) {
      stack.length = i;
      break;
    }
  }
  return p + 1;
}

function tryShieldLeafStringProperty(
  xml: string,
  tag: { end: number; name: string },
  propSchema: unknown,
  ranges: Array<{ end: number; key: string; start: number }>
): number | null {
  if (!isStringValueSchema(propSchema)) {
    return null;
  }
  const close = findMatchingRawCloseTag(xml, tag.end, tag.name);
  if (!close) {
    return null;
  }
  if (close.contentEnd > tag.end) {
    ranges.push({ start: tag.end, end: close.contentEnd, key: tag.name });
  }
  return close.end;
}

function stepShieldArrayChildTag(
  xml: string,
  tag: { end: number; name: string },
  parent: SchemaPathFrame,
  stack: SchemaPathFrame[],
  ranges: Array<{ end: number; key: string; start: number }>
): number {
  const itemSchema = itemSchemaAt(parent.schema, parent.arrayIndex);
  if (tag.name === "array" && containerType(itemSchema) !== "array") {
    stack.push({ name: tag.name, schema: parent.schema, arrayIndex: 0 });
    return tag.end;
  }
  if (
    tag.name !== "item" &&
    tag.name !== parent.name &&
    containerType(itemSchema) === "object"
  ) {
    const propSchema = objectPropertySchema(itemSchema, tag.name);
    if (propSchema !== undefined) {
      const shieldedEnd = tryShieldLeafStringProperty(
        xml,
        tag,
        propSchema,
        ranges
      );
      if (shieldedEnd !== null) {
        return shieldedEnd;
      }
      stack.push({ name: tag.name, schema: propSchema, arrayIndex: 0 });
      return tag.end;
    }
  }
  parent.arrayIndex += 1;
  stack.push({ name: tag.name, schema: itemSchema, arrayIndex: 0 });
  return tag.end;
}

function stepShieldOpenTag(
  xml: string,
  tag: { end: number; name: string; selfClosing: boolean },
  stack: SchemaPathFrame[],
  ranges: Array<{ end: number; key: string; start: number }>
): number {
  const parent = stack.at(-1);
  const parentType = parent ? containerType(parent.schema) : undefined;
  if (tag.selfClosing) {
    if (parent && parentType === "array") {
      parent.arrayIndex += 1;
    }
    return tag.end;
  }
  if (parent && parentType === "object") {
    const childSchema = objectPropertySchema(parent.schema, tag.name);
    const shieldedEnd = tryShieldLeafStringProperty(
      xml,
      tag,
      childSchema,
      ranges
    );
    if (shieldedEnd !== null) {
      return shieldedEnd;
    }
    stack.push({ name: tag.name, schema: childSchema, arrayIndex: 0 });
    return tag.end;
  }
  if (parent && parentType === "array") {
    return stepShieldArrayChildTag(xml, tag, parent, stack, ranges);
  }
  stack.push({ name: tag.name, schema: undefined, arrayIndex: 0 });
  return tag.end;
}

function findSchemaPathStringRanges(
  xml: string,
  schema: unknown
): Array<{ start: number; end: number; key: string }> {
  const ranges: Array<{ start: number; end: number; key: string }> = [];
  const stack: SchemaPathFrame[] = [{ name: "", schema, arrayIndex: 0 }];
  let pos = 0;

  while (pos < xml.length) {
    const lt = xml.indexOf("<", pos);
    if (lt === -1) {
      break;
    }
    const skipped = skipXmlPrologConstruct(xml, lt);
    if (skipped !== null) {
      pos = skipped;
      continue;
    }
    if (xml[lt + 1] === "/") {
      pos = consumeShieldCloseTag(xml, lt, stack);
      continue;
    }
    const tag = readShieldOpenTag(xml, lt);
    pos = tag ? stepShieldOpenTag(xml, tag, stack, ranges) : lt + 1;
  }

  return ranges;
}

function collectStringShieldRanges(
  actualXmlInner: string,
  deepStringTypedProps: Set<string>,
  schema: unknown
): Array<{ start: number; end: number; key: string }> {
  if (schema !== undefined && containerType(schema) === "object") {
    return findSchemaPathStringRanges(actualXmlInner, schema);
  }
  const ranges: Array<{ start: number; end: number; key: string }> = [];
  for (const key of deepStringTypedProps) {
    for (const r of findAllInnerRanges(actualXmlInner, key)) {
      if (r.end > r.start) {
        ranges.push({ ...r, key });
      }
    }
  }
  return ranges;
}

function choosePlaceholderPrefix(xml: string): string {
  const base = "__RXML_PLACEHOLDER_";
  if (!xml.includes(base)) {
    return base;
  }
  let nonce = 0;
  while (xml.includes(`${base}${nonce}_`)) {
    nonce += 1;
  }
  return `${base}${nonce}_`;
}

export function shieldStringTagsWithPlaceholders(
  actualXmlInner: string,
  deepStringTypedProps: Set<string>,
  onError?: ParseOptions["onError"],
  schema?: unknown
): { originalContentMap: Map<string, string>; xmlInnerForParsing: string } {
  const originalContentMap = new Map<string, string>();
  try {
    const ranges = collectStringShieldRanges(
      actualXmlInner,
      deepStringTypedProps,
      schema
    );

    if (ranges.length === 0) {
      return { originalContentMap, xmlInnerForParsing: actualXmlInner };
    }

    const prefix = choosePlaceholderPrefix(actualXmlInner);
    const sorted = [...ranges].sort((a, b) => a.start - b.start);
    let rebuilt = "";
    let cursor = 0;
    for (const r of sorted) {
      if (r.start < cursor) {
        continue;
      }
      if (cursor < r.start) {
        rebuilt += actualXmlInner.slice(cursor, r.start);
      }
      const placeholder = `${prefix}${r.key}_${r.start}_${r.end}__`;
      const originalContent = actualXmlInner.slice(r.start, r.end);
      originalContentMap.set(placeholder, originalContent);
      rebuilt += placeholder;
      cursor = r.end;
    }
    if (cursor < actualXmlInner.length) {
      rebuilt += actualXmlInner.slice(cursor);
    }
    return { originalContentMap, xmlInnerForParsing: rebuilt };
  } catch (error) {
    if (onError) {
      onError(
        "RXML: Failed to replace string placeholders, falling back to original XML.",
        { error }
      );
    }
    return { originalContentMap, xmlInnerForParsing: actualXmlInner };
  }
}
