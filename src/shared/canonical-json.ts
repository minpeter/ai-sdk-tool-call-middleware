/**
 * Canonical deterministic JSON serialization utilities for prompt-cache
 * stability and tool-definition fingerprinting.
 *
 * Never mutates input values; sorts object keys deterministically by Unicode
 * code point while preserving array element order; bounds recursion depth.
 */

const MAX_CANONICAL_DEPTH = 256;

const PROTOCOL_TAG_BREAKOUT_RE =
  /<(?=\s*(?:\/?\s*(?:tools|tool_call|tool|rules|important|function|parameter|arg_key|arg_value)\b|!--))|-->/gi;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function compareCodePoints(left: string, right: string): number {
  const leftLen = left.length;
  const rightLen = right.length;
  let i = 0;
  let j = 0;
  while (i < leftLen && j < rightLen) {
    const leftCp = left.codePointAt(i) ?? -1;
    const rightCp = right.codePointAt(j) ?? -1;
    if (leftCp !== rightCp) {
      return leftCp - rightCp;
    }
    i += leftCp > 0xff_ff ? 2 : 1;
    j += rightCp > 0xff_ff ? 2 : 1;
  }
  return leftLen - i - (rightLen - j);
}

export interface CanonicalizeJsonOptions {
  /** Keys to omit recursively from serialized objects (for example, `["$schema"]`). */
  omitKeys?: ReadonlySet<string>;
}

const SCHEMA_MAP_PARENT_KEYS = new Set([
  "properties",
  "patternProperties",
  "$defs",
  "definitions",
]);

function canonicalizeInternal(
  value: unknown,
  omitKeys: ReadonlySet<string> | undefined,
  seen: Set<object>,
  depth: number,
  parentKey?: string
): unknown {
  if (depth > MAX_CANONICAL_DEPTH) {
    throw new RangeError(
      `Canonical JSON serialization exceeded maximum depth (${MAX_CANONICAL_DEPTH})`
    );
  }

  if (Array.isArray(value)) {
    if (seen.has(value)) {
      throw new TypeError("Converting circular structure to canonical JSON");
    }
    seen.add(value);
    const out = value.map((item) =>
      canonicalizeInternal(item, omitKeys, seen, depth + 1)
    );
    seen.delete(value);
    return out;
  }

  if (isPlainObject(value)) {
    if (seen.has(value)) {
      throw new TypeError("Converting circular structure to canonical JSON");
    }
    const toJson = (value as { toJSON?: unknown }).toJSON;
    if (typeof toJson === "function") {
      seen.add(value);
      const converted = (toJson as () => unknown).call(value);
      const out = canonicalizeInternal(
        converted,
        omitKeys,
        seen,
        depth + 1,
        parentKey
      );
      seen.delete(value);
      return out;
    }
    seen.add(value);
    const preserveOwnKeys =
      parentKey !== undefined && SCHEMA_MAP_PARENT_KEYS.has(parentKey);
    const keys = Object.keys(value).sort(compareCodePoints);
    const out: Record<string, unknown> = {};
    for (const key of keys) {
      if (!preserveOwnKeys && omitKeys?.has(key)) {
        continue;
      }
      const entry = value[key];
      if (
        entry === undefined ||
        typeof entry === "function" ||
        typeof entry === "symbol"
      ) {
        continue;
      }
      out[key] = canonicalizeInternal(entry, omitKeys, seen, depth + 1, key);
    }
    seen.delete(value);
    return out;
  }

  return value;
}

/**
 * Returns a fresh copy of `value` with all object keys sorted deterministically
 * by Unicode code point. Never mutates `value`.
 */
export function canonicalizeJsonValue(
  value: unknown,
  options?: CanonicalizeJsonOptions
): unknown {
  return canonicalizeInternal(value, options?.omitKeys, new Set<object>(), 0);
}

/**
 * Neutralizes XML/protocol tag-breakout sequences (such as `</tools>`,
 * `<tool_call>`, `</tool>`, `<rules>`, `<!--`, `-->`) inside a JSON string
 * using standard RFC 8259 `\u003c` / `\u003e` escapes. `JSON.parse` decodes
 * the output back to the exact original value.
 */
export function neutralizeJsonProtocolTagBreakout(json: string): string {
  if (!(json.includes("<") || json.includes("-->"))) {
    return json;
  }
  return json.replace(PROTOCOL_TAG_BREAKOUT_RE, (match) =>
    match === "-->" ? "--\\u003e" : "\\u003c"
  );
}

export interface CanonicalJsonStringifyOptions extends CanonicalizeJsonOptions {
  /**
   * Escape protocol XML tag-breakout sequences (`</tools>`, `<tool_call>`, etc.)
   * using valid JSON `\u003c`/`\u003e` escapes so embedded JSON cannot break
   * out of XML prompt containers.
   */
  neutralizeTagBreakout?: boolean;
}

/**
 * Deterministic canonical JSON stringification for prompt-cache stability.
 */
export function canonicalJsonStringify(
  value: unknown,
  options?: CanonicalJsonStringifyOptions
): string {
  const canonical = canonicalizeJsonValue(value, options);
  const serialized = JSON.stringify(canonical) ?? "null";
  return options?.neutralizeTagBreakout
    ? neutralizeJsonProtocolTagBreakout(serialized)
    : serialized;
}
