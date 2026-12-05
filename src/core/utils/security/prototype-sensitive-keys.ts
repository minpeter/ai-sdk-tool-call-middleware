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
const PROTOTYPE_SENSITIVE_XML_TEXT_KEY_AFTER_GT_REGEX =
  />\s*(?:<!\[CDATA\[)?\s*(?:__proto__\s*:|(?:constructor|prototype)\s*:\s*(?:$|\r?\n|[[{"']|[^\r\n<]*\r?\n\s*(?:"[^"\r\n]+"|'[^'\r\n]+'|[A-Za-z0-9_][A-Za-z0-9_.-]*)\s*:))/gi;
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

/**
 * Linear-time equivalent of matching `<\s*[A-Za-z_][\w.:-]*\b[^>]*>` followed
 * by a prototype-sensitive structured key: anchors on `>` so repeated `<tag`
 * prefixes before a shared `>` cannot trigger quadratic backtracking, while
 * still covering malformed opening tags containing `<` before `>`.
 */
function hasPrototypeSensitiveXmlTextKey(text: string): boolean {
  PROTOTYPE_SENSITIVE_XML_TEXT_KEY_AFTER_GT_REGEX.lastIndex = 0;
  let match = PROTOTYPE_SENSITIVE_XML_TEXT_KEY_AFTER_GT_REGEX.exec(text);
  while (match !== null) {
    const gtIndex = match.index;
    const prevGt = text.lastIndexOf(">", gtIndex - 1);
    if (
      PROTOTYPE_SENSITIVE_XML_OPEN_HEAD_REGEX.test(
        text.slice(prevGt + 1, gtIndex)
      )
    ) {
      return true;
    }
    PROTOTYPE_SENSITIVE_XML_TEXT_KEY_AFTER_GT_REGEX.lastIndex = gtIndex + 1;
    match = PROTOTYPE_SENSITIVE_XML_TEXT_KEY_AFTER_GT_REGEX.exec(text);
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
