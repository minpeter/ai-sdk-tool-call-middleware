import type { LanguageModelV4FunctionTool } from "@ai-sdk/provider";
import YAML from "yaml";
import { isPrototypeSensitiveKey } from "../../../shared/prototype-keys";
import { safeToolCallMetadataText } from "../../utils/primitives/protocol-utils";
import { toolCallTextHasPrototypeSensitiveKey } from "../../utils/security/prototype-sensitive-keys";
import {
  parseSchemaKeyedRawStrings,
  parseXmlChildrenAsArgs,
  repairUnindentedBlockScalars,
} from "./salvage-parsing";

const LEADING_WHITESPACE_RE = /^(\s*)/;
const INCOMPLETE_MAPPING_TAIL_RE = /^[^:[\]{}-][^:]*:\s*$/;
const INCOMPLETE_SEQUENCE_TAIL_RE = /^-\s*$/;
const BLOCK_SCALAR_KEY_RE = /:\s*[|>][-+0-9]*\s*$/;
const PLAIN_MAPPING_VALUE_RE = /^[^:[\]{}-][^:]*:\s*(.+)$/;
const PLAIN_SEQUENCE_VALUE_RE = /^-\s+(.+)$/;

// A YAML block scalar is not prefix-stable while it is streaming: indentation
// discovered by later lines and the final chomping decision can rewrite text
// that was already parsed. Buffer these bodies until the closing tool tag so
// emitted JSON deltas can never disagree with the final parse.
export const YAML_BLOCK_SCALAR_HEADER_RE =
  /^(?:[^\r\n]*:\s*|[ \t]*-\s*)[|>][1-9+-]{0,2}(?:[ \t]+#.*)?\r?$/m;

interface LastMeaningfulLineInfo {
  indent: number;
  index: number;
  raw: string;
  trimmed: string;
}

type YamlParseFailure =
  | { kind: "yaml-parse-error"; errors: readonly string[] }
  | { kind: "yaml-non-mapping" };

type YamlParseResult =
  | { ok: true; value: Record<string, unknown> }
  | { ok: false; failure: YamlParseFailure };

function normalizeYamlContent(yamlContent: string): {
  normalized: string;
  nonEmptyLines: string[];
} {
  let normalized = yamlContent;
  if (normalized.startsWith("\n")) {
    normalized = normalized.slice(1);
  }

  const lines = normalized.split("\n");
  const nonEmptyLines = lines.filter((line) => line.trim().length > 0);
  if (nonEmptyLines.length === 0) {
    return { normalized: "", nonEmptyLines };
  }

  const minIndent = Math.min(
    ...nonEmptyLines.map((line) => {
      const match = line.match(LEADING_WHITESPACE_RE);
      return match ? match[1].length : 0;
    })
  );
  if (minIndent > 0) {
    normalized = lines.map((line) => line.slice(minIndent)).join("\n");
  }

  return { normalized, nonEmptyLines };
}

function parseYamlDocumentAsMapping(normalized: string): {
  value: Record<string, unknown> | null;
  errors: string[];
} {
  try {
    const doc = YAML.parseDocument(normalized);
    const errors = doc.errors.map((e: { message: string }) => e.message);
    const result = doc.toJSON();

    if (result === null) {
      return { value: {}, errors };
    }
    if (typeof result !== "object" || Array.isArray(result)) {
      return { value: null, errors };
    }
    return { value: result as Record<string, unknown>, errors };
  } catch (error) {
    return {
      value: null,
      errors: [
        error instanceof Error ? error.message : "Unknown YAML parsing error",
      ],
    };
  }
}

function getLastMeaningfulLineInfo(
  input: string
): LastMeaningfulLineInfo | null {
  const lines = input.split("\n");
  let index = lines.length - 1;
  while (index >= 0) {
    const raw = lines[index] ?? "";
    const trimmed = raw.trim();
    if (trimmed.length > 0 && !trimmed.startsWith("#")) {
      return {
        index,
        raw,
        trimmed,
        indent: raw.length - raw.trimStart().length,
      };
    }
    index -= 1;
  }
  return null;
}

function dropLastMeaningfulLine(input: string): string | null {
  const lineInfo = getLastMeaningfulLineInfo(input);
  if (!lineInfo) {
    return null;
  }

  return input.split("\n").slice(0, lineInfo.index).join("\n").trimEnd();
}

function hasIncompleteMappingTail(normalized: string): boolean {
  const lineInfo = getLastMeaningfulLineInfo(normalized);
  if (!lineInfo) {
    return false;
  }
  return INCOMPLETE_MAPPING_TAIL_RE.test(lineInfo.trimmed);
}

function hasIncompleteSequenceTail(normalized: string): boolean {
  const lineInfo = getLastMeaningfulLineInfo(normalized);
  if (!lineInfo) {
    return false;
  }
  return INCOMPLETE_SEQUENCE_TAIL_RE.test(lineInfo.trimmed);
}

function hasSplitNestedKeyTail(normalized: string): boolean {
  const lineInfo = getLastMeaningfulLineInfo(normalized);
  if (!lineInfo) {
    return false;
  }

  const { trimmed, indent, index } = lineInfo;
  if (indent === 0) {
    return false;
  }
  if (
    trimmed.startsWith("#") ||
    trimmed.startsWith("-") ||
    trimmed.includes(":")
  ) {
    return false;
  }

  const lines = normalized.split("\n");
  let parentIndex = index - 1;
  while (parentIndex >= 0) {
    const parentRaw = lines[parentIndex] ?? "";
    const parentTrimmed = parentRaw.trim();
    if (parentTrimmed.length === 0 || parentTrimmed.startsWith("#")) {
      parentIndex -= 1;
      continue;
    }

    const parentIndent = parentRaw.length - parentRaw.trimStart().length;
    if (parentIndent >= indent) {
      parentIndex -= 1;
      continue;
    }

    if (!parentTrimmed.endsWith(":")) {
      return false;
    }
    if (BLOCK_SCALAR_KEY_RE.test(parentTrimmed)) {
      return false;
    }
    return true;
  }

  return false;
}

function extractTrailingPlainScalarValue(line: string): string | null {
  if (BLOCK_SCALAR_KEY_RE.test(line)) {
    return null;
  }

  const mappingMatch = line.match(PLAIN_MAPPING_VALUE_RE);
  const sequenceMatch = line.match(PLAIN_SEQUENCE_VALUE_RE);
  const value = mappingMatch?.[1] ?? sequenceMatch?.[1];
  if (!value) {
    return null;
  }

  const trimmedValue = value.trim();
  if (trimmedValue.length === 0) {
    return null;
  }
  if (trimmedValue.startsWith('"') || trimmedValue.startsWith("'")) {
    return null;
  }
  if (
    trimmedValue.startsWith("{") ||
    trimmedValue.startsWith("[") ||
    trimmedValue.startsWith("|") ||
    trimmedValue.startsWith(">")
  ) {
    return null;
  }

  return trimmedValue;
}

function hasUnterminatedPlainScalarTail(normalized: string): boolean {
  if (normalized.endsWith("\n")) {
    return false;
  }

  const lineInfo = getLastMeaningfulLineInfo(normalized);
  if (!lineInfo) {
    return false;
  }

  return extractTrailingPlainScalarValue(lineInfo.trimmed) != null;
}

function hasUnstableProgressTail(normalized: string): boolean {
  return (
    hasIncompleteMappingTail(normalized) ||
    hasIncompleteSequenceTail(normalized) ||
    hasSplitNestedKeyTail(normalized) ||
    hasUnterminatedPlainScalarTail(normalized)
  );
}

function trimTrailingNewlineInUnknown(value: unknown): unknown {
  if (typeof value === "string") {
    return value.endsWith("\n") ? value.slice(0, -1) : value;
  }

  if (Array.isArray(value)) {
    return value.map((item) => trimTrailingNewlineInUnknown(item));
  }

  if (value && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>).map(([key, item]) => [
        key,
        trimTrailingNewlineInUnknown(item),
      ])
    );
  }

  return value;
}

function stabilizeParsedValueForStreamProgress<T>(value: T, source: string): T {
  if (source.endsWith("\n")) {
    return value;
  }

  return trimTrailingNewlineInUnknown(value) as T;
}

function yamlFailureCause(failure: YamlParseFailure): Record<string, unknown> {
  if (failure.kind === "yaml-parse-error") {
    return { kind: "yaml-parse-error", errors: failure.errors };
  }
  return { kind: "yaml-non-mapping" };
}

export function safeYamlFailureCause(
  failure: YamlParseFailure,
  rawToolCallText: string
): Record<string, unknown> {
  if (!toolCallTextHasPrototypeSensitiveKey(rawToolCallText)) {
    return yamlFailureCause(failure);
  }
  if (failure.kind === "yaml-parse-error") {
    return {
      kind: "yaml-parse-error",
      errors: [safeToolCallMetadataText(rawToolCallText)],
    };
  }
  return { kind: "yaml-non-mapping" };
}

export function buildSchemaPropNameSet(
  toolName: string | null | undefined,
  tools: LanguageModelV4FunctionTool[]
): Set<string> | null {
  if (!toolName) {
    return null;
  }
  const tool = tools.find((t) => t.name === toolName);
  const properties = (
    tool?.inputSchema as
      | { properties?: Record<string, unknown> }
      | null
      | undefined
  )?.properties;
  if (!properties || typeof properties !== "object") {
    return null;
  }
  const names = Object.keys(properties).filter(
    (key) => !isPrototypeSensitiveKey(key)
  );
  return names.length > 0 ? new Set(names) : null;
}

export function parseYamlContent(
  yamlContent: string,
  schemaPropNames?: Set<string> | null
): YamlParseResult {
  const { normalized, nonEmptyLines } = normalizeYamlContent(yamlContent);
  if (nonEmptyLines.length === 0) {
    return { ok: true, value: {} };
  }

  const parsed = parseYamlDocumentAsMapping(normalized);
  if (parsed.errors.length > 0) {
    const repairedBlock = repairUnindentedBlockScalars(
      normalized,
      schemaPropNames ?? null
    );
    if (repairedBlock !== null) {
      const reparsed = parseYamlDocumentAsMapping(repairedBlock);
      if (reparsed.errors.length === 0 && reparsed.value !== null) {
        return { ok: true, value: reparsed.value };
      }
    }
    const salvaged =
      parseXmlChildrenAsArgs(yamlContent) ??
      parseSchemaKeyedRawStrings(
        yamlContent,
        schemaPropNames ?? null,
        parseYamlDocumentAsMapping
      );
    if (salvaged) {
      return { ok: true, value: salvaged };
    }
    return {
      ok: false,
      failure: { kind: "yaml-parse-error", errors: parsed.errors },
    };
  }

  if (parsed.value === null) {
    const salvaged =
      parseXmlChildrenAsArgs(yamlContent) ??
      parseSchemaKeyedRawStrings(
        yamlContent,
        schemaPropNames ?? null,
        parseYamlDocumentAsMapping
      );
    if (salvaged) {
      return { ok: true, value: salvaged };
    }
    return { ok: false, failure: { kind: "yaml-non-mapping" } };
  }

  return { ok: true, value: parsed.value };
}

export function parseYamlContentForStreamProgress(
  yamlContent: string
): Record<string, unknown> | null {
  const { normalized, nonEmptyLines } = normalizeYamlContent(yamlContent);
  if (nonEmptyLines.length === 0) {
    return {};
  }

  let candidate = normalized;
  while (true) {
    const parsed = parseYamlDocumentAsMapping(candidate);
    if (parsed.errors.length === 0 && !hasUnstableProgressTail(candidate)) {
      if (candidate.trim().length === 0 && normalized.trim().length > 0) {
        return null;
      }
      return stabilizeParsedValueForStreamProgress(parsed.value, candidate);
    }

    const truncated = dropLastMeaningfulLine(candidate);
    if (truncated == null || truncated === candidate) {
      return null;
    }
    candidate = truncated;
  }
}
