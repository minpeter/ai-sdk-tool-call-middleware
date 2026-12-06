import { parse as parseRJSON } from "../rjson";
import { isPrototypeSensitiveKey } from "../shared/prototype-keys";
import { decodeIfFullyXmlEscaped } from "../shared/xml-escape";

/** Python literals models leak into JSON-ish payloads (`True`, `None`). */
const IDENTIFIER_CHAR_REGEX = /[\w$]/;
const XML_CHILD_VALUE_CLOSED_RE = /^<([A-Za-z_][\w.-]*)\s*>([^<]*)<\/\1\s*>$/;
const XML_CHILD_VALUE_OPEN_RE = /^<([A-Za-z_][\w.-]*)\s*>([^<]*\S[^<]*)$/;
const XML_CHILD_OPEN_TAG_AT_RE = /<([A-Za-z_][\w.-]*)\s*(\/?)>/y;
const XML_CHILD_WHITESPACE_AT_RE = /\s+/y;

const PYTHON_LITERAL_REPLACEMENTS: Record<string, string> = {
  True: "true",
  False: "false",
  None: "null",
};

/**
 * Replace bare Python literals (`True`/`False`/`None`) with their JSON
 * equivalents, quote-aware so occurrences inside string values (e.g.
 * `{'note': 'True story'}`) are never touched.
 */
// biome-ignore lint/complexity/noExcessiveCognitiveComplexity: Quote-aware token replacement requires explicit string-state transitions.
function normalizePythonLiterals(s: string): string {
  let quote: '"' | "'" | null = null;
  let escaped = false;
  let out: string[] | null = null;
  let chunkStart = 0;

  for (let i = 0; i < s.length; i += 1) {
    const ch = s[i];
    if (quote !== null) {
      if (escaped) {
        escaped = false;
      } else if (ch === "\\") {
        escaped = true;
      } else if (ch === quote) {
        quote = null;
      }
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }

    const replacement =
      ch === "T" || ch === "F" || ch === "N"
        ? Object.keys(PYTHON_LITERAL_REPLACEMENTS).find(
            (token) =>
              s.startsWith(token, i) &&
              !IDENTIFIER_CHAR_REGEX.test(s[i - 1] ?? "") &&
              !IDENTIFIER_CHAR_REGEX.test(s[i + token.length] ?? "")
          )
        : undefined;
    if (replacement) {
      out ??= [];
      out.push(
        s.slice(chunkStart, i),
        PYTHON_LITERAL_REPLACEMENTS[replacement]
      );
      i += replacement.length - 1;
      chunkStart = i + 1;
    }
  }

  if (out === null) {
    return s;
  }
  out.push(s.slice(chunkStart));
  return out.join("");
}

function hasPrototypeSensitiveOwnKey(value: unknown): boolean {
  if (!value || typeof value !== "object") {
    return false;
  }
  if (Array.isArray(value)) {
    return value.some(hasPrototypeSensitiveOwnKey);
  }
  for (const key of Object.keys(value as Record<string, unknown>)) {
    if (isPrototypeSensitiveKey(key)) {
      return true;
    }
    if (hasPrototypeSensitiveOwnKey((value as Record<string, unknown>)[key])) {
      return true;
    }
  }
  return false;
}

function tryParseStructuredCandidate(candidate: string): unknown {
  const first = candidate.trimStart().charAt(0);
  if (first !== "{" && first !== "[") {
    return;
  }
  // Python literals are normalized up front (quote-aware, so string values
  // are untouched); otherwise the relaxed parser would absorb bare `None` /
  // `True` tokens as identifier strings before the normalized candidate ran.
  const normalized = normalizePythonLiterals(candidate);
  try {
    const parsed = JSON.parse(normalized) as unknown;
    if (!hasPrototypeSensitiveOwnKey(parsed)) {
      return parsed;
    }
    return;
  } catch {
    // try relaxed JSON next
  }
  try {
    let foundPrototypeSensitiveKey = false;
    const parsed = parseRJSON(normalized, (key: string, value: unknown) => {
      if (isPrototypeSensitiveKey(key)) {
        foundPrototypeSensitiveKey = true;
        return;
      }
      return value;
    });
    if (foundPrototypeSensitiveKey || hasPrototypeSensitiveOwnKey(parsed)) {
      return;
    }
    return parsed;
  } catch {
    // not parseable as a structured value
  }
}

/**
 * Parse a string that should have been a structured value: strict JSON,
 * then relaxed JSON (single quotes, unquoted keys), then Python-literal
 * normalization (`True`/`False`/`None` — observed live on KAT Coder Pro).
 * Only when raw JSON/relaxed-JSON parsing fails (e.g. XML-escaped `&quot;`
 * delimiters), falls back to `decodeIfFullyXmlEscaped` so valid JSON payloads
 * with literal entities like `"&lt;"` stay untouched.
 */
export function parseLooseStructuredString(s: string): unknown {
  const direct = tryParseStructuredCandidate(s);
  if (direct !== undefined) {
    return direct;
  }
  if (!s.includes("&")) {
    return;
  }
  const decoded = decodeIfFullyXmlEscaped(s);
  if (decoded === s) {
    return;
  }
  return tryParseStructuredCandidate(decoded);
}

function appendXmlChildValue(
  record: Record<string, unknown>,
  key: string,
  value: unknown
): void {
  const existing = record[key];
  if (existing === undefined) {
    record[key] = value;
  } else if (Array.isArray(existing)) {
    existing.push(value);
  } else {
    record[key] = [existing, value];
  }
}

function skipXmlChildWhitespace(s: string, pos: number): number {
  XML_CHILD_WHITESPACE_AT_RE.lastIndex = pos;
  const match = XML_CHILD_WHITESPACE_AT_RE.exec(s);
  return match ? XML_CHILD_WHITESPACE_AT_RE.lastIndex : pos;
}

function matchingCloseTagEndAt(s: string, lt: number, tagName: string): number {
  if (!s.startsWith(`</${tagName}`, lt)) {
    return -1;
  }
  const after = skipXmlChildWhitespace(s, lt + 2 + tagName.length);
  return s[after] === ">" ? after + 1 : -1;
}

function findMatchingXmlChildClose(
  s: string,
  from: number,
  tagName: string
): { contentEnd: number; end: number } | null {
  let depth = 1;
  let pos = from;
  while (pos < s.length) {
    const lt = s.indexOf("<", pos);
    if (lt === -1) {
      return null;
    }
    const closeEnd = matchingCloseTagEndAt(s, lt, tagName);
    if (closeEnd !== -1) {
      depth -= 1;
      if (depth === 0) {
        return { contentEnd: lt, end: closeEnd };
      }
      pos = closeEnd;
      continue;
    }
    XML_CHILD_OPEN_TAG_AT_RE.lastIndex = lt;
    const openMatch = XML_CHILD_OPEN_TAG_AT_RE.exec(s);
    if (openMatch && openMatch[1] === tagName) {
      if (openMatch[2] !== "/") {
        depth += 1;
      }
      pos = XML_CHILD_OPEN_TAG_AT_RE.lastIndex;
      continue;
    }
    pos = lt + 1;
  }
  return null;
}

function decodeXmlChildLeaf(inner: string): string {
  if (!inner.includes("&")) {
    return inner;
  }
  const first = inner.charAt(0);
  if (
    (first === "{" || first === "[") &&
    tryParseStructuredCandidate(inner) !== undefined
  ) {
    return inner;
  }
  return decodeIfFullyXmlEscaped(inner);
}

function parseBalancedXmlChildren(s: string): Record<string, unknown> | null {
  const record = Object.create(null) as Record<string, unknown>;
  let pos = skipXmlChildWhitespace(s, 0);
  let hasEntries = false;

  while (pos < s.length) {
    XML_CHILD_OPEN_TAG_AT_RE.lastIndex = pos;
    const openMatch = XML_CHILD_OPEN_TAG_AT_RE.exec(s);
    if (!openMatch) {
      return null;
    }
    const key = openMatch[1] ?? "";
    if (!key || isPrototypeSensitiveKey(key)) {
      return null;
    }
    const openEnd = XML_CHILD_OPEN_TAG_AT_RE.lastIndex;
    if (openMatch[2] === "/") {
      appendXmlChildValue(record, key, "");
      hasEntries = true;
      pos = skipXmlChildWhitespace(s, openEnd);
      continue;
    }
    const close = findMatchingXmlChildClose(s, openEnd, key);
    if (!close) {
      return null;
    }
    const inner = s.slice(openEnd, close.contentEnd).trim();
    appendXmlChildValue(record, key, decodeXmlChildLeaf(inner));
    hasEntries = true;
    pos = skipXmlChildWhitespace(s, close.end);
  }

  return hasEntries ? record : null;
}

function parseLineOrientedXmlChildrenValue(
  s: string
): Record<string, unknown> | null {
  const lines = s
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
  if (lines.length === 0 || !lines[0].startsWith("<")) {
    return null;
  }
  const record = Object.create(null) as Record<string, unknown>;
  for (const line of lines) {
    const match =
      XML_CHILD_VALUE_CLOSED_RE.exec(line) ??
      XML_CHILD_VALUE_OPEN_RE.exec(line);
    if (!match) {
      return null;
    }
    const [, key] = match;
    if (isPrototypeSensitiveKey(key)) {
      return null;
    }
    // Match the yaml-xml protocol's body fallback: decode a value only when
    // the model escaped all of it (never corrupting raw JSON), and merge
    // repeated keys into arrays.
    const value = decodeXmlChildLeaf((match[2] ?? "").trim());
    appendXmlChildValue(record, key, value);
  }
  return record;
}

/**
 * Parse top-level XML child elements (`<key>value</key>`, multiline or
 * self-closing) into a record, falling back to line-oriented parsing
 * (observed live on Cohere Command R+) that tolerates a missing close tag on a
 * line. Leaves nested markup inside each child raw so string-typed properties
 * preserve HTML while object/array/union properties recurse schema-driven.
 */
export function parseXmlChildrenValue(
  s: string
): Record<string, unknown> | null {
  const trimmed = s.trim();
  if (!trimmed.startsWith("<")) {
    return null;
  }
  return (
    parseBalancedXmlChildren(trimmed) ??
    parseLineOrientedXmlChildrenValue(trimmed)
  );
}
