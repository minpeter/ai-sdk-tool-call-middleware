import { createHash } from "node:crypto";
import type { LanguageModelV4FunctionTool } from "@ai-sdk/provider";
import { isExternalSchemaRef } from "../../../schema-coerce";
import { canonicalJsonStringify } from "../../../shared/canonical-json";

/**
 * Strips terminal ANSI CSI/OSC escape sequences, Unicode bidirectional
 * override/isolate/mark controls, and zero-width spoofing characters from
 * untrusted tool metadata (descriptions, titles, enum labels, error text).
 *
 * Per OWASP MCP Security guidance, text sanitization alone cannot establish
 * safety, so pair this with full-definition TOFU pinning and independent
 * authorization outside the model.
 */
const ANSI_ESC = "\u001b";
const ANSI_BEL = "\u0007";
const ANSI_ESCAPE_RE = new RegExp(
  `${ANSI_ESC}(?:\\[[0-9;?]*[ -/]*[@-~]|\\][^${ANSI_BEL}${ANSI_ESC}]*(?:${ANSI_BEL}|${ANSI_ESC}\\\\))`,
  "g"
);
const EXTERNAL_URI_SCHEME_RE = /^(?:https?|file|ftp|data):/i;
const BIDI_AND_ZERO_WIDTH_RE =
  /[\u200B-\u200F\u061C\u202A-\u202E\u2060\u2066-\u2069\uFEFF]/g;

const PROSE_TAG_BREAKOUT_RE =
  /<(?=\s*(?:\/?\s*(?:tools|tool_call|tool|rules|important|function|parameter|arg_key|arg_value)\b|!--))|-->/gi;

const MAX_SCHEMA_WALK_DEPTH = 64;
const MAX_SCHEMA_WALK_NODES = 10_000;

export interface ExternalSchemaRefFinding {
  keyword: "$id" | "$ref";
  path: string;
  uri: string;
}

export function stripControlAndBidiSequences(text: string): string {
  if (text.length === 0) {
    return text;
  }
  return text.replace(ANSI_ESCAPE_RE, "").replace(BIDI_AND_ZERO_WIDTH_RE, "");
}

/**
 * Neutralizes XML/protocol tag-breakout sequences (`</tools>`, `<tool_call>`,
 * `</tool>`, `<rules>`, `<IMPORTANT>`, `<!--`, `-->`) in prose text rendered
 * inside XML-delimited prompt sections.
 */
export function neutralizePromptTagBreakout(text: string): string {
  if (!(text.includes("<") || text.includes("-->"))) {
    return text;
  }
  return text.replace(PROSE_TAG_BREAKOUT_RE, (match) =>
    match === "-->" ? "--&gt;" : "&lt;"
  );
}

/**
 * Sanitizes untrusted tool metadata prose (such as tool or parameter
 * descriptions) against terminal/bidi spoofing and prompt tag breakout.
 */
export function sanitizeToolMetadataText(text: string): string {
  return neutralizePromptTagBreakout(stripControlAndBidiSequences(text));
}

/**
 * Recursively strips ANSI escapes and Unicode bidi/zero-width spoofing
 * characters from string metadata fields (`description`, `title`, `$comment`)
 * inside a cloned JSON Schema without mutating the source schema or altering
 * semantic constraints (`enum`, `const`, `pattern`, `default`).
 */
export function sanitizeSchemaMetadataStrings<T>(
  value: T,
  depth = 0,
  seen = new Set<object>()
): T {
  if (
    depth > MAX_SCHEMA_WALK_DEPTH ||
    value === null ||
    typeof value !== "object"
  ) {
    return value;
  }
  if (seen.has(value)) {
    return value;
  }
  seen.add(value);

  if (Array.isArray(value)) {
    const out = value.map((item) =>
      sanitizeSchemaMetadataStrings(item, depth + 1, seen)
    );
    seen.delete(value);
    return out as unknown as T;
  }

  const record = value as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  for (const [key, entry] of Object.entries(record)) {
    if (
      (key === "description" || key === "title" || key === "$comment") &&
      typeof entry === "string"
    ) {
      out[key] = stripControlAndBidiSequences(entry);
    } else {
      out[key] = sanitizeSchemaMetadataStrings(entry, depth + 1, seen);
    }
  }
  seen.delete(value);
  return out as T;
}

function recordExternalRefKeywords(
  record: Record<string, unknown>,
  path: string,
  findings: ExternalSchemaRefFinding[]
): void {
  if (typeof record.$ref === "string" && isExternalSchemaRef(record.$ref)) {
    findings.push({
      keyword: "$ref",
      path: path || "$",
      uri: record.$ref,
    });
  }
  if (
    typeof record.$id === "string" &&
    EXTERNAL_URI_SCHEME_RE.test(record.$id.trim())
  ) {
    findings.push({
      keyword: "$id",
      path: path || "$",
      uri: record.$id,
    });
  }
}

/**
 * Detects external `$ref` or `$id` URIs (e.g. `http://`, `https://`, `file://`)
 * inside a JSON Schema without making any network or filesystem requests.
 * Enforces bounded depth and node budgets to fail closed against DoS inputs.
 */
export function detectExternalSchemaRefs(schema: unknown): {
  findings: ExternalSchemaRefFinding[];
  truncated: boolean;
} {
  const findings: ExternalSchemaRefFinding[] = [];
  let visitedNodes = 0;
  let truncated = false;
  const seen = new Set<object>();

  const walk = (node: unknown, path: string, depth: number): void => {
    if (truncated || node === null || typeof node !== "object") {
      return;
    }
    if (
      depth > MAX_SCHEMA_WALK_DEPTH ||
      visitedNodes >= MAX_SCHEMA_WALK_NODES
    ) {
      truncated = true;
      return;
    }
    if (seen.has(node)) {
      return;
    }
    visitedNodes += 1;
    seen.add(node);

    if (Array.isArray(node)) {
      for (let i = 0; i < node.length; i += 1) {
        walk(node[i], `${path}[${i}]`, depth + 1);
      }
      seen.delete(node);
      return;
    }

    const record = node as Record<string, unknown>;
    recordExternalRefKeywords(record, path, findings);
    for (const [key, entry] of Object.entries(record)) {
      walk(entry, path ? `${path}.${key}` : key, depth + 1);
    }
    seen.delete(node);
  };

  walk(schema, "", 0);
  return { findings, truncated };
}

/**
 * Computes a deterministic SHA-256 TOFU fingerprint over the COMPLETE tool
 * definition (`name`, `title`, `description`, `inputSchema`, `outputSchema`,
 * `annotations`, `inputExamples`, and any extra tool metadata).
 *
 * Flipping any field — including remote MCP `annotations` such as
 * `readOnlyHint` or `destructiveHint` without editing prose — changes the
 * digest so hosts can force re-approval on rug pulls.
 */
export function fingerprintToolDefinition(
  tool: LanguageModelV4FunctionTool & Record<string, unknown>
): string {
  const canonicalPayload = canonicalJsonStringify({
    name: tool.name,
    title: tool.title,
    description: tool.description,
    inputSchema: tool.inputSchema,
    outputSchema: tool.outputSchema,
    annotations: tool.annotations,
    inputExamples: tool.inputExamples,
    strict: tool.strict,
  });
  return createHash("sha256").update(canonicalPayload).digest("hex");
}
