import { parse as parseRJSON } from "../../../rjson";
import { PROTOTYPE_SENSITIVE_KEYS } from "../../../shared/prototype-keys";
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
const PROTOTYPE_SENSITIVE_XML_OPEN_HEAD_REGEX = /<\s*[A-Za-z_][\w.:-]*\b/;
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
  const lastBlocker = Math.max(
    text.lastIndexOf("<", contentEnd - 1),
    text.lastIndexOf("\r", contentEnd - 1)
  );
  return { lastBlocker, lineEnd, nextLineHasYamlKey: true };
}

function xmlTextKeyFollowsGt(
  text: string,
  gtIndex: number,
  getLineCache: (valStart: number) => XmlTextKeyLineCache
): boolean {
  let cursor = skipWhitespaceChars(text, gtIndex + 1);
  if (
    text[cursor] === "<" &&
    text.slice(cursor, cursor + 9).toLowerCase() === "<![cdata["
  ) {
    cursor = skipWhitespaceChars(text, cursor + 9);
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
    nextChar === "\r" ||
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

/**
 * Linear-time equivalent of matching `<\s*[A-Za-z_][\w.:-]*\b[^>]*>` followed
 * by a prototype-sensitive structured key. Scans `>` left-to-right over
 * disjoint pre-`>` slices and caches line-end metadata once per line, keeping
 * malformed `<` openings covered while guaranteeing O(N) time on repeated
 * `<tool_call `, bare `>`, and `>constructor:` inputs.
 */
function hasPrototypeSensitiveXmlTextKey(text: string): boolean {
  let prevGt = -1;
  let gt = text.indexOf(">", 0);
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
  while (gt !== -1) {
    if (
      PROTOTYPE_SENSITIVE_XML_OPEN_HEAD_REGEX.test(
        text.slice(prevGt + 1, gt)
      ) &&
      xmlTextKeyFollowsGt(text, gt, getLineCache)
    ) {
      return true;
    }
    prevGt = gt;
    gt = text.indexOf(">", gt + 1);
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

function stringLeafHasPrototypeSensitiveArgumentKey(text: string): boolean {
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
