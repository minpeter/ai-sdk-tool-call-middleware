import { parse as parseRJSON } from "../../../rjson";
import { PROTOTYPE_SENSITIVE_KEYS } from "../../../shared/prototype-keys";
import { xmlNameEndAt } from "../../../shared/xml-name";
import {
  decodeJsonUnicodeEscapes,
  decodeStructuredTextEscapes,
} from "./structured-text-escapes";

const PROTOTYPE_SENSITIVE_ARGUMENT_KEYS = PROTOTYPE_SENSITIVE_KEYS;
const PROTOTYPE_SENSITIVE_WORD_REGEX = /__proto__|constructor|prototype/i;
const PROTOTYPE_SENSITIVE_JSON_KEY_TEXT_REGEX =
  /\\?["'](?:__proto__|constructor|prototype)\\?["']\s*:|[{,]\s*(?:__proto__|constructor|prototype)\s*:/;
const PROTOTYPE_SENSITIVE_TEXT_REGEX =
  /\\?["'](?:__proto__|constructor|prototype)\\?["']\s*:|[{,]\s*(?:__proto__|constructor|prototype)\s*:|<\s*(?:__proto__|constructor|prototype)(?:\s|>|\/|$)|<\s*(?:parameter|param|argument|arg)\s*=\s*["']?(?:__proto__|constructor|prototype)(?:["']?\s|["']?\s*\/?>|$)|<\s*(?:parameter|param|argument|arg)\b(?=[^>]*\bname\s*=\s*(?:"\s*(?:__proto__|constructor|prototype)\s*"|'\s*(?:__proto__|constructor|prototype)\s*'|(?:__proto__|constructor|prototype)(?=[\s/>]|$)))|<\s*(?:parameter|param|argument|arg)\s*>\s*(?:__proto__|constructor|prototype)\s*<\s*\/\s*(?:parameter|param|argument|arg)\s*>/i;
const XML_TEXT_PROTOTYPE_KEY_AT_REGEX =
  /(__proto__|constructor|prototype)\s*:/iy;
const XML_TEXT_NEXT_LINE_YAML_KEY_AT_REGEX =
  /\s*(?:"[^"\r\n]+"|'[^'\r\n]+'|[A-Za-z0-9_][A-Za-z0-9_.-]*)\s*:/y;
const WHITESPACE_CHAR_REGEX = /\s/;
const PROTOTYPE_SENSITIVE_YAML_KEY_TEXT_REGEX =
  /(?:^|\n)\s*(?:__proto__|constructor|prototype)\s*:/i;
const PROTO_PROPERTY_YAML_KEY_TEXT_REGEX = /(?:^|\n)\s*__proto__\s*:/i;
const PROTOTYPE_SENSITIVE_STRING_YAML_KEY_TEXT_REGEX =
  /(?:^|\n)\s*(?:constructor|prototype)\s*:\s*(?:$|\r?\n|[[{"'])/i;
const PROTOTYPE_SENSITIVE_STRUCTURED_YAML_KEY_TEXT_REGEX =
  /(?:^|\n)\s*(?:__proto__|constructor|prototype)\s*:\s*(?:$|\r?\n|[[{"']|true\b|false\b|null\b|[-+]?\d)/i;
const YAML_MAPPING_KEY_TEXT_REGEX =
  /(?:^|\n)\s*(?:"[^"\r\n]+"|'[^'\r\n]+'|[A-Za-z0-9_][A-Za-z0-9_.-]*)\s*:/;
const YAML_MAPPING_KEY_TEXT_GLOBAL_REGEX =
  /(?:^|\n)\s*(?:"[^"\r\n]+"|'[^'\r\n]+'|[A-Za-z0-9_][A-Za-z0-9_.-]*)\s*:/g;

type JsonParseResult =
  | { readonly ok: true; readonly value: unknown }
  | { readonly ok: false };

type RelaxedJsonParseResult =
  | {
      readonly ok: true;
      readonly sawPrototypeSensitiveKey: boolean;
      readonly value: unknown;
    }
  | { readonly ok: false; readonly sawPrototypeSensitiveKey: boolean };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function markUnseen(value: object, seen: Set<object>): boolean {
  if (seen.has(value)) {
    return false;
  }
  seen.add(value);
  return true;
}

function enqueueArrayItems(
  value: unknown,
  seen: Set<object>,
  stack: unknown[]
): boolean {
  if (!Array.isArray(value)) {
    return false;
  }
  if (markUnseen(value, seen)) {
    stack.push(...value);
  }
  return true;
}

function hasUnsafePrototype(record: Record<string, unknown>): boolean {
  const prototype = Object.getPrototypeOf(record);
  return prototype !== null && prototype !== Object.prototype;
}

function enqueueRecordOwnValues(
  record: Record<string, unknown>,
  stack: unknown[]
): boolean {
  for (const key of Object.getOwnPropertyNames(record)) {
    if (
      isPrototypeSensitiveArgumentKey(key) ||
      isPrototypeSensitiveArgumentKey(decodeJsonUnicodeEscapes(key))
    ) {
      return true;
    }
    const descriptor = Object.getOwnPropertyDescriptor(record, key);
    if (descriptor && "value" in descriptor) {
      stack.push(descriptor.value);
    }
  }
  return false;
}

function parseJsonText(text: string): JsonParseResult {
  try {
    return { ok: true, value: JSON.parse(text) };
  } catch (error) {
    if (error instanceof SyntaxError) {
      return { ok: false };
    }
    throw error;
  }
}

function parseRelaxedJsonText(text: string): RelaxedJsonParseResult {
  let sawPrototypeSensitiveKey = false;
  try {
    const parsed = parseRJSON(text, {
      relaxed: true,
      reviver: (key, value) => {
        if (isPrototypeSensitiveArgumentKey(key)) {
          sawPrototypeSensitiveKey = true;
          return;
        }
        return value;
      },
    });
    return { ok: true, sawPrototypeSensitiveKey, value: parsed };
  } catch (error) {
    if (error instanceof Error) {
      return { ok: false, sawPrototypeSensitiveKey };
    }
    throw error;
  }
}

export function isPrototypeSensitiveArgumentKey(key: string): boolean {
  return PROTOTYPE_SENSITIVE_ARGUMENT_KEYS.has(key);
}

function skipWhitespaceChars(text: string, from: number): number {
  let cursor = from;
  while (
    cursor < text.length &&
    WHITESPACE_CHAR_REGEX.test(text[cursor] ?? "")
  ) {
    cursor += 1;
  }
  return cursor;
}

function skipHorizontalWhitespaceChars(text: string, from: number): number {
  let cursor = from;
  while (cursor < text.length) {
    const ch = text[cursor] ?? "";
    if (ch === "\n" || ch === "\r" || !WHITESPACE_CHAR_REGEX.test(ch)) {
      break;
    }
    cursor += 1;
  }
  return cursor;
}

interface XmlTextKeyLineCache {
  lastBlocker: number;
  lineEnd: number;
  nextLineHasYamlKey: boolean;
}

function readXmlTextKeyLineCache(
  text: string,
  valStart: number
): XmlTextKeyLineCache {
  const lineEnd = text.indexOf("\n", valStart);
  if (lineEnd === -1) {
    return {
      lastBlocker: text.length,
      lineEnd: text.length,
      nextLineHasYamlKey: false,
    };
  }
  XML_TEXT_NEXT_LINE_YAML_KEY_AT_REGEX.lastIndex = lineEnd + 1;
  const nextLineHasYamlKey = XML_TEXT_NEXT_LINE_YAML_KEY_AT_REGEX.test(text);
  if (!nextLineHasYamlKey) {
    return { lastBlocker: lineEnd, lineEnd, nextLineHasYamlKey: false };
  }
  const contentEnd =
    lineEnd > 0 && text[lineEnd - 1] === "\r" ? lineEnd - 1 : lineEnd;
  let lastBlocker = -1;
  for (let i = contentEnd - 1; i >= valStart; i -= 1) {
    const ch = text[i];
    if (ch === "<" || ch === "\r") {
      lastBlocker = i;
      break;
    }
  }
  return { lastBlocker, lineEnd, nextLineHasYamlKey: true };
}

function skipLeadingXmlNoise(
  text: string,
  from: number,
  findCommentClose: (at: number) => number
): number | null {
  let cursor = skipWhitespaceChars(text, from);
  while (cursor < text.length) {
    if (text.startsWith("<!--", cursor)) {
      const close = findCommentClose(cursor + 4);
      if (close === -1) {
        return null;
      }
      cursor = skipWhitespaceChars(text, close + 3);
      continue;
    }
    if (
      text[cursor] === "<" &&
      text.slice(cursor, cursor + 9).toLowerCase() === "<![cdata["
    ) {
      cursor = skipWhitespaceChars(text, cursor + 9);
      continue;
    }
    if (text.startsWith("]]>", cursor)) {
      cursor = skipWhitespaceChars(text, cursor + 3);
      continue;
    }
    break;
  }
  return cursor;
}

function xmlTextKeyFollowsGt(
  text: string,
  gtIndex: number,
  getLineCache: (valStart: number) => XmlTextKeyLineCache,
  findCommentClose: (at: number) => number
): boolean {
  const cursor = skipLeadingXmlNoise(text, gtIndex + 1, findCommentClose);
  if (cursor === null) {
    return false;
  }
  XML_TEXT_PROTOTYPE_KEY_AT_REGEX.lastIndex = cursor;
  const keyMatch = XML_TEXT_PROTOTYPE_KEY_AT_REGEX.exec(text);
  if (!keyMatch) {
    return false;
  }
  if ((keyMatch[1] ?? "").toLowerCase() === "__proto__") {
    return true;
  }
  const valStart = skipHorizontalWhitespaceChars(
    text,
    cursor + keyMatch[0].length
  );
  if (valStart >= text.length) {
    return true;
  }
  const nextChar = text[valStart];
  if (
    (nextChar === "\r" && text[valStart + 1] === "\n") ||
    nextChar === "\n" ||
    nextChar === "[" ||
    nextChar === "{" ||
    nextChar === '"' ||
    nextChar === "'"
  ) {
    return true;
  }
  const lineCache = getLineCache(valStart);
  return lineCache.nextLineHasYamlKey && lineCache.lastBlocker < valStart;
}

function openTagNameEndAfterLt(text: string, ltIndex: number): number {
  const nameStart = skipWhitespaceChars(text, ltIndex + 1);
  const nameEnd = xmlNameEndAt(text, nameStart);
  return nameEnd > nameStart ? nameEnd : -1;
}

/**
 * Linear-time XML open-tag + prototype-sensitive text key scanner.
 * Scans `<tag ...>` left-to-right (supporting Unicode tag names, quoted `>` in
 * attributes, XML comments, and adjacent CDATA sections) and caches per-line
 * metadata once per line so repeated `<tool_call `, bare `>`, `>constructor:`,
 * and LF-only multi-line inputs all run in O(N) time.
 */
// biome-ignore lint/complexity/noExcessiveCognitiveComplexity: single-pass O(N) XML open-tag scanner with attribute quote, comment, and line-cache tracking.
function hasPrototypeSensitiveXmlTextKey(text: string): boolean {
  let lineCacheStart = -1;
  let lineCache: XmlTextKeyLineCache | null = null;
  const getLineCache = (valStart: number): XmlTextKeyLineCache => {
    if (
      lineCache !== null &&
      valStart >= lineCacheStart &&
      valStart <= lineCache.lineEnd
    ) {
      return lineCache;
    }
    lineCacheStart = valStart;
    lineCache = readXmlTextKeyLineCache(text, valStart);
    return lineCache;
  };

  let lastCommentClose: number | undefined;
  let cachedCommentFrom = -1;
  let cachedCommentClose = -1;
  const findCommentClose = (from: number): number => {
    if (lastCommentClose === undefined) {
      lastCommentClose = text.lastIndexOf("-->");
    }
    if (lastCommentClose < from) {
      return -1;
    }
    if (
      cachedCommentFrom !== -1 &&
      from >= cachedCommentFrom &&
      from <= cachedCommentClose
    ) {
      return cachedCommentClose;
    }
    const close = text.indexOf("-->", from);
    cachedCommentFrom = from;
    cachedCommentClose = close;
    return close;
  };

  let lastDoubleQuote: number | undefined;
  let lastSingleQuote: number | undefined;
  const hasClosingQuote = (quote: '"' | "'", at: number): boolean => {
    if (quote === '"') {
      if (lastDoubleQuote === undefined) {
        lastDoubleQuote = text.lastIndexOf('"');
      }
      return lastDoubleQuote > at;
    }
    if (lastSingleQuote === undefined) {
      lastSingleQuote = text.lastIndexOf("'");
    }
    return lastSingleQuote > at;
  };

  let pos = 0;
  let inOpenTag = false;
  let tagQuote: '"' | "'" | null = null;
  while (pos < text.length) {
    if (!inOpenTag) {
      const lt = text.indexOf("<", pos);
      if (lt === -1) {
        break;
      }
      if (text.startsWith("<!--", lt)) {
        const close = findCommentClose(lt + 4);
        pos = close === -1 ? text.length : close + 3;
        continue;
      }
      const nameEnd = openTagNameEndAfterLt(text, lt);
      if (nameEnd !== -1) {
        inOpenTag = true;
        tagQuote = null;
        pos = nameEnd;
        continue;
      }
      pos = lt + 1;
      continue;
    }

    const ch = text[pos];
    if (tagQuote !== null) {
      if (ch === tagQuote) {
        tagQuote = null;
      } else if (
        ch === ">" &&
        xmlTextKeyFollowsGt(text, pos, getLineCache, findCommentClose)
      ) {
        return true;
      }
      pos += 1;
      continue;
    }

    if ((ch === '"' || ch === "'") && hasClosingQuote(ch, pos)) {
      tagQuote = ch;
      pos += 1;
      continue;
    }
    if (ch === ">") {
      if (xmlTextKeyFollowsGt(text, pos, getLineCache, findCommentClose)) {
        return true;
      }
      inOpenTag = false;
      pos += 1;
      continue;
    }
    if (ch === "<") {
      if (text.startsWith("<!--", pos)) {
        inOpenTag = false;
        const close = findCommentClose(pos + 4);
        pos = close === -1 ? text.length : close + 3;
        continue;
      }
      const nameEnd = openTagNameEndAfterLt(text, pos);
      if (nameEnd !== -1) {
        pos = nameEnd;
        continue;
      }
    }
    pos += 1;
  }
  return false;
}

export function toolCallTextHasPrototypeSensitiveKey(text: string): boolean {
  const decoded = decodeStructuredTextEscapes(text);
  if (!PROTOTYPE_SENSITIVE_WORD_REGEX.test(decoded)) {
    return false;
  }
  return (
    PROTOTYPE_SENSITIVE_TEXT_REGEX.test(decoded) ||
    hasPrototypeSensitiveXmlTextKey(decoded) ||
    hasPrototypeSensitiveYamlKeyText(decoded)
  );
}

function hasPrototypeSensitiveYamlKeyText(text: string): boolean {
  if (!PROTOTYPE_SENSITIVE_YAML_KEY_TEXT_REGEX.test(text)) {
    return false;
  }
  if (PROTOTYPE_SENSITIVE_STRUCTURED_YAML_KEY_TEXT_REGEX.test(text)) {
    return true;
  }
  const mappingKeys = text.match(YAML_MAPPING_KEY_TEXT_GLOBAL_REGEX) ?? [];
  return mappingKeys.length > 1;
}

function stringLeafHasPrototypeSensitiveYamlKeyText(text: string): boolean {
  if (PROTO_PROPERTY_YAML_KEY_TEXT_REGEX.test(text)) {
    return true;
  }
  if (!PROTOTYPE_SENSITIVE_YAML_KEY_TEXT_REGEX.test(text)) {
    return false;
  }
  if (PROTOTYPE_SENSITIVE_STRING_YAML_KEY_TEXT_REGEX.test(text)) {
    return true;
  }
  const mappingKeys = text.match(YAML_MAPPING_KEY_TEXT_GLOBAL_REGEX) ?? [];
  return mappingKeys.length > 1;
}

const XML_AMP_ENTITY_REGEX = /&amp;/i;

function mayContainPrototypeSensitiveKeyText(text: string): boolean {
  const decoded = decodeStructuredTextEscapes(text);
  return (
    PROTOTYPE_SENSITIVE_WORD_REGEX.test(decoded) ||
    decoded.includes("\\u") ||
    decoded.includes("&#") ||
    XML_AMP_ENTITY_REGEX.test(decoded)
  );
}

function stringLeafHasPrototypeSensitiveArgumentKey(text: string): boolean {
  if (!mayContainPrototypeSensitiveKeyText(text)) {
    return false;
  }
  const decoded = decodeStructuredTextEscapes(text).trimStart();
  const looksJsonLike = decoded.startsWith("{") || decoded.startsWith("[");
  if (looksJsonLike) {
    const json = parseJsonText(text);
    if (json.ok) {
      return hasPrototypeSensitiveArgumentValue(json.value);
    }
    const relaxedJson = parseRelaxedJsonText(text);
    if (relaxedJson.sawPrototypeSensitiveKey) {
      return true;
    }
    if (relaxedJson.ok) {
      return hasPrototypeSensitiveArgumentValue(relaxedJson.value);
    }
  }
  const looksStructured =
    looksJsonLike ||
    decoded.startsWith("<") ||
    PROTOTYPE_SENSITIVE_YAML_KEY_TEXT_REGEX.test(decoded) ||
    YAML_MAPPING_KEY_TEXT_REGEX.test(decoded);
  if (!looksStructured) {
    return false;
  }
  if (stringLeafHasPrototypeSensitiveYamlKeyText(decoded)) {
    return true;
  }
  if (PROTOTYPE_SENSITIVE_YAML_KEY_TEXT_REGEX.test(decoded)) {
    return false;
  }
  return toolCallTextHasPrototypeSensitiveKey(text);
}

export function hasPrototypeSensitiveStructuralKey(value: unknown): boolean {
  const seen = new Set<object>();
  const stack: unknown[] = [value];

  while (stack.length > 0) {
    const current = stack.pop();
    if (enqueueArrayItems(current, seen, stack)) {
      continue;
    }
    if (!isRecord(current)) {
      continue;
    }
    if (!markUnseen(current, seen)) {
      continue;
    }
    if (hasUnsafePrototype(current)) {
      return true;
    }
    if (enqueueRecordOwnValues(current, stack)) {
      return true;
    }
  }

  return false;
}

function hasPrototypeSensitiveArgumentValue(value: unknown): boolean {
  const seen = new Set<object>();
  const stack: unknown[] = [value];

  while (stack.length > 0) {
    const current = stack.pop();
    if (typeof current === "string") {
      if (stringLeafHasPrototypeSensitiveArgumentKey(current)) {
        return true;
      }
      continue;
    }
    if (enqueueArrayItems(current, seen, stack)) {
      continue;
    }
    if (!isRecord(current)) {
      continue;
    }
    if (!markUnseen(current, seen)) {
      continue;
    }
    if (hasUnsafePrototype(current)) {
      return true;
    }
    if (enqueueRecordOwnValues(current, stack)) {
      return true;
    }
  }

  return false;
}

export function toolCallInputHasPrototypeSensitiveKey(input: unknown): boolean {
  if (typeof input !== "string") {
    return hasPrototypeSensitiveArgumentValue(input);
  }
  if (!mayContainPrototypeSensitiveKeyText(input)) {
    return false;
  }
  const json = parseJsonText(input);
  if (json.ok) {
    return hasPrototypeSensitiveArgumentValue(json.value);
  }
  const relaxedJson = parseRelaxedJsonText(input);
  if (relaxedJson.sawPrototypeSensitiveKey) {
    return true;
  }
  if (relaxedJson.ok) {
    return hasPrototypeSensitiveArgumentValue(relaxedJson.value);
  }
  return (
    PROTOTYPE_SENSITIVE_JSON_KEY_TEXT_REGEX.test(input) ||
    toolCallTextHasPrototypeSensitiveKey(input)
  );
}
