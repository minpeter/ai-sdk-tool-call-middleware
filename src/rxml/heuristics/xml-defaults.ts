/**
 * Default heuristics for XML fragment parsing.
 * Modular, reusable versions of normalization/repair logic from morph-xml-protocol.
 */

import { unwrapJsonSchema } from "../../schema-coerce";
import { escapeRegExp } from "../../shared/regex";
import { XML_NAME_CHAR_SOURCE, XML_NAME_SOURCE } from "../../shared/xml-name";
import { parse } from "../core/parser";
import { balanceTagsWithSchema } from "./balance-tags";
import type {
  HeuristicResult,
  IntermediateCall,
  PipelineConfig,
  ToolCallHeuristic,
} from "./engine";

const MALFORMED_CLOSE_SOURCE = `</\\s+(${XML_NAME_CHAR_SOURCE}+)\\s*>`;
const MALFORMED_CLOSE_RE_G = new RegExp(MALFORMED_CLOSE_SOURCE, "gu");
const MALFORMED_CLOSE_RE = new RegExp(MALFORMED_CLOSE_SOURCE, "u");
const WHITESPACE_REGEX = /\s/;
// Tag names follow the shared rxml name rule (`user.id`, `café`, `도시`, ...).
const TAG_NAME_AT_RE = new RegExp(XML_NAME_SOURCE, "uy");
const STEP_TAG_RE = /<step>([\s\S]*?)<\/step>/i;
const STATUS_TAG_RE = /<status>([\s\S]*?)<\/status>/i;

export const normalizeCloseTagsHeuristic: ToolCallHeuristic = {
  id: "normalize-close-tags",
  phase: "pre-parse",
  applies: () => true,
  run: (ctx: IntermediateCall): HeuristicResult => {
    const normalized = ctx.rawSegment.replace(MALFORMED_CLOSE_RE_G, "</$1>");
    if (normalized !== ctx.rawSegment) {
      return { rawSegment: normalized };
    }
    return {};
  },
};

/**
 * What a literal `<` becomes while repairs reparse the text: the marker the
 * caller put in `ctx.meta.literalLtMarker` (restored to `<` after parsing, so
 * values stay as written), or `&lt;` without one.
 */
function literalLtMarkerOf(ctx: IntermediateCall): string {
  const marker = ctx.meta?.literalLtMarker;
  return typeof marker === "string" && marker.length > 0 ? marker : "&lt;";
}

export const escapeInvalidLtHeuristic: ToolCallHeuristic = {
  id: "escape-invalid-lt",
  phase: "pre-parse",
  applies: () => true,
  run: (ctx: IntermediateCall): HeuristicResult => {
    const escaped = escapeInvalidLt(ctx.rawSegment, literalLtMarkerOf(ctx));
    if (escaped !== ctx.rawSegment) {
      return { rawSegment: escaped };
    }
    return {};
  },
};

export const balanceTagsHeuristic: ToolCallHeuristic = {
  id: "balance-tags",
  phase: "fallback-reparse",
  applies: (ctx: IntermediateCall): boolean => {
    const original = (ctx.meta?.originalContent as string) || ctx.rawSegment;
    const normalized = original.replace(MALFORMED_CLOSE_RE_G, "</$1>");
    const balanced = balanceTagsWithSchema(original, ctx.schema);
    const hasMalformedClose = MALFORMED_CLOSE_RE.test(original);

    if (
      !hasMalformedClose &&
      balanced.length > normalized.length &&
      ctx.errors.length === 0
    ) {
      return false;
    }
    return balanced !== normalized;
  },
  run: (ctx: IntermediateCall): HeuristicResult => {
    const original = (ctx.meta?.originalContent as string) || ctx.rawSegment;
    const balanced = balanceTagsWithSchema(original, ctx.schema);
    const escaped = escapeInvalidLt(balanced, literalLtMarkerOf(ctx));
    return { rawSegment: escaped, reparse: true };
  },
};

/**
 * Publicly exported RXML fallback heuristic kept for backward compatibility
 * (see `xml-defaults.unit.test.ts`): Codex-style shell tools with an array
 * `command` property occasionally emit duplicate string tags (e.g. `workdir`),
 * where only the last occurrence should survive reparse.
 */
export const dedupeShellStringTagsHeuristic: ToolCallHeuristic = {
  id: "dedupe-shell-string-tags",
  phase: "fallback-reparse",
  applies: (ctx: IntermediateCall): boolean =>
    shouldDeduplicateStringTags(ctx.schema),
  run: (ctx: IntermediateCall): HeuristicResult => {
    const names = getStringPropertyNames(ctx.schema);
    let deduped = ctx.rawSegment;
    for (const key of names) {
      deduped = dedupeSingleTag(deduped, key);
    }
    if (deduped !== ctx.rawSegment) {
      return { rawSegment: deduped, reparse: true };
    }
    return {};
  },
};

export const repairAgainstSchemaHeuristic: ToolCallHeuristic = {
  id: "repair-against-schema",
  phase: "post-parse",
  applies: (ctx: IntermediateCall): boolean =>
    ctx.parsed !== null && typeof ctx.parsed === "object",
  run: (ctx: IntermediateCall): HeuristicResult => {
    const repaired = repairParsedAgainstSchema(ctx.parsed, ctx.schema);
    if (repaired !== ctx.parsed) {
      return { parsed: repaired };
    }
    return {};
  },
};

export const defaultPipelineConfig: PipelineConfig = {
  preParse: [normalizeCloseTagsHeuristic, escapeInvalidLtHeuristic],
  fallbackReparse: [balanceTagsHeuristic, dedupeShellStringTagsHeuristic],
  postParse: [repairAgainstSchemaHeuristic],
};

const INDEX_TAG_RE = /^<(\d+)(?:>|\/?>)/;

function isIndexTagAt(xml: string, pos: number): boolean {
  const remaining = xml.slice(pos);
  return INDEX_TAG_RE.test(remaining);
}

/** indexOf with a reusable forward cache: lookups only move forward, so the
 * last hit serves every position before it and the whole pass stays linear. */
function forwardFinder(xml: string, needle: string) {
  let from = -1;
  let at = -1;
  return (position: number): number => {
    if (from !== -1 && position >= from && (at === -1 || at >= position)) {
      return at;
    }
    from = position;
    at = xml.indexOf(needle, position);
    return at;
  };
}

// Only ASCII digits start a name, for index tags such as `</0>`.
const CLOSE_TAG_AT_RE = new RegExp(
  String.raw`<\/[\p{L}0-9_:]${XML_NAME_CHAR_SOURCE}*\s*>`,
  "uy"
);
const DECLARATION_AT_RE = /<![A-Z]/y;

function matchesAt(re: RegExp, xml: string, position: number): boolean {
  re.lastIndex = position;
  return re.test(xml);
}

/** End of the sticky match of `re` at `position`, or -1. */
function matchEndAt(re: RegExp, xml: string, position: number): number {
  return matchesAt(re, xml, position) ? re.lastIndex : -1;
}

/**
 * Escapes every `<` that does not start real markup, so code and prose in
 * string values (`a <b`, `"</"`, `<?php` without `?>`, `<!b`) parse as text
 * instead of becoming unclosed elements that later repairs corrupt. Each such
 * `<` becomes `marker` (`&lt;` by default).
 */
function escapeInvalidLt(xml: string, marker = "&lt;"): string {
  const len = xml.length;
  const nextGt = forwardFinder(xml, ">");
  const nextLt = forwardFinder(xml, "<");
  const nextPiEnd = forwardFinder(xml, "?>");
  const nextCommentEnd = forwardFinder(xml, "-->");
  const nextCdataEnd = forwardFinder(xml, "]]>");

  const isOpenTagAt = (at: number, nameEnd: number): boolean => {
    const after = xml[nameEnd] ?? "";
    if (!(after === ">" || after === "/" || WHITESPACE_REGEX.test(after))) {
      return false;
    }
    const gt = nextGt(nameEnd);
    const lt = nextLt(at + 1);
    return gt !== -1 && (lt === -1 || lt > gt);
  };

  const isMarkupAt = (at: number): boolean => {
    const next = at + 1 < len ? xml[at + 1] : "";
    if (next === "/") {
      return matchesAt(CLOSE_TAG_AT_RE, xml, at);
    }
    if (next === "?") {
      return nextPiEnd(at + 2) !== -1;
    }
    if (next === "!") {
      if (xml.startsWith("<!--", at)) {
        return nextCommentEnd(at + 4) !== -1;
      }
      if (xml.startsWith("<![CDATA[", at)) {
        return nextCdataEnd(at + 9) !== -1;
      }
      return matchesAt(DECLARATION_AT_RE, xml, at);
    }
    const nameEnd = matchEndAt(TAG_NAME_AT_RE, xml, at + 1);
    if (nameEnd !== -1) {
      return isOpenTagAt(at, nameEnd);
    }
    return isIndexTagAt(xml, at);
  };

  // CDATA, comments and processing instructions are literal: copy them through
  // their terminator untouched (escaping inside CDATA would change its text).
  const literalEndAt = (at: number): number => {
    if (xml.startsWith("<![CDATA[", at)) {
      return nextCdataEnd(at + 9) + 3;
    }
    if (xml.startsWith("<!--", at)) {
      return nextCommentEnd(at + 4) + 3;
    }
    if (xml[at + 1] === "?") {
      return nextPiEnd(at + 2) + 2;
    }
    return -1;
  };

  let out = "";
  let i = 0;
  while (i < len) {
    const ch = xml[i];
    if (ch !== "<") {
      out += ch;
      i += 1;
      continue;
    }
    if (!isMarkupAt(i)) {
      out += marker;
      i += 1;
      continue;
    }
    const literalEnd = literalEndAt(i);
    if (literalEnd > i) {
      out += xml.slice(i, literalEnd);
      i = literalEnd;
      continue;
    }
    out += ch;
    i += 1;
  }
  return out;
}

/**
 * Extract properties from a JSON schema, handling $ref unwrapping.
 * Returns undefined if schema is invalid or has no properties.
 */
function extractSchemaProperties(
  schema: unknown
): Record<string, unknown> | undefined {
  const unwrapped = unwrapJsonSchema(schema);
  if (!unwrapped || typeof unwrapped !== "object") {
    return;
  }
  return (unwrapped as { properties?: Record<string, unknown> }).properties;
}

function shouldDeduplicateStringTags(schema: unknown): boolean {
  const props = extractSchemaProperties(schema);
  if (!props) {
    return false;
  }
  const commandRaw = props.command;
  if (!commandRaw) {
    return false;
  }
  const command = unwrapJsonSchema(commandRaw) as { type?: string } | undefined;
  return command?.type === "array";
}

function getStringPropertyNames(schema: unknown): string[] {
  const props = extractSchemaProperties(schema);
  if (!props) {
    return [];
  }
  const names: string[] = [];
  for (const key of Object.keys(props)) {
    const prop = unwrapJsonSchema(props[key]) as { type?: string } | undefined;
    if (prop?.type === "string") {
      names.push(key);
    }
  }
  return names;
}

function dedupeSingleTag(xml: string, key: string): string {
  const escaped = escapeRegExp(key);
  const re = new RegExp(`<${escaped}>([\\s\\S]*?)<\\/${escaped}>`, "g");
  const matches = Array.from(xml.matchAll(re));
  if (matches.length <= 1) {
    return xml;
  }
  const last = matches.at(-1);
  let result = "";
  let cursor = 0;
  for (const m of matches) {
    const idx = m.index ?? 0;
    result += xml.slice(cursor, idx);
    if (last && idx === (last.index ?? -1)) {
      result += m[0];
    }
    cursor = idx + m[0].length;
  }
  result += xml.slice(cursor);
  return result;
}

function repairParsedAgainstSchema(input: unknown, schema: unknown): unknown {
  if (!input || typeof input !== "object") {
    return input;
  }
  const properties = extractSchemaProperties(schema);
  if (!properties) {
    return input;
  }
  applySchemaProps(input as Record<string, unknown>, properties);
  return input;
}

interface PropSchema {
  items?: unknown;
  type?: string;
}

function applySchemaProps(
  obj: Record<string, unknown>,
  properties: Record<string, unknown>
): void {
  for (const key of Object.keys(obj)) {
    const propSchema = properties[key];
    if (!propSchema) {
      continue;
    }
    const prop = unwrapJsonSchema(propSchema) as PropSchema | undefined;
    if (prop?.type === "array" && prop.items) {
      const itemSchema = unwrapJsonSchema(prop.items);
      obj[key] = coerceArrayItems(obj[key], itemSchema);
      continue;
    }
    if (prop?.type === "object") {
      const val = obj[key];
      if (val && typeof val === "object") {
        obj[key] = repairParsedAgainstSchema(val, prop);
      }
    }
  }
}

function coerceArrayItems(
  val: unknown,
  itemSchema: unknown
): unknown[] | unknown {
  if (!Array.isArray(val)) {
    return val;
  }
  return val.map((v) => coerceArrayItem(v, itemSchema));
}

function coerceArrayItem(v: unknown, itemSchema: unknown): unknown {
  const itemType = (itemSchema as { type?: string })?.type;
  if (typeof v === "string" && itemType === "object") {
    const parsed = tryParseStringToSchemaObject(v, itemSchema);
    if (parsed !== null) {
      return parsed;
    }
    const fallback = extractStepStatusFromString(
      v.replace(MALFORMED_CLOSE_RE_G, "</$1>")
    );
    if (fallback) {
      return fallback;
    }
    return v;
  }
  if (v && typeof v === "object" && itemType === "object") {
    return repairParsedAgainstSchema(v, itemSchema);
  }
  return v;
}

function tryParseStringToSchemaObject(
  xml: string,
  itemSchema: unknown
): unknown | null {
  try {
    const normalized = xml.replace(MALFORMED_CLOSE_RE_G, "</$1>");
    const fixed = parse(normalized, itemSchema, { noChildNodes: [] });
    return typeof fixed === "string" ? null : (fixed as unknown);
  } catch {
    return null;
  }
}

function extractStepStatusFromString(
  normXml: string
): Record<string, string> | null {
  const stepMatch = normXml.match(STEP_TAG_RE);
  const statusMatch = normXml.match(STATUS_TAG_RE);
  if (stepMatch && statusMatch) {
    return { step: stepMatch[1], status: statusMatch[1] };
  }
  return null;
}

export { balanceTags } from "./balance-tags";
export {
  dedupeSingleTag,
  escapeInvalidLt,
  getStringPropertyNames,
  repairParsedAgainstSchema,
  shouldDeduplicateStringTags,
};
