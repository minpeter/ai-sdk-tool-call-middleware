/**
 * XML entity decoding for Qwen3Coder-family parameter values.
 *
 * Values are raw text, as the model wrote them, with one exception: a
 * string value the model evidently XML-escaped as a whole (`i &lt;= 10`) is
 * decoded (see decodeIfFullyXmlEscaped). Text the schema coercion reads as
 * JSON (array and object parameters) always stays raw: decoding `\"&quot;\"`
 * inside a JSON string breaks the JSON.
 */
import type { LanguageModelV4FunctionTool } from "@ai-sdk/provider";
import { getSchemaType, unwrapJsonSchema } from "../../../schema-coerce";
import { getPatternSchemasForKey } from "../../../schema-coerce/safe-pattern-regex";
import {
  decodeIfFullyXmlEscaped,
  stableFullyXmlEscapedPrefix,
} from "../../../shared/xml-escape";

/**
 * How the schema coercion reads a parameter's text, which decides whether
 * it may be decoded:
 * - `json`: an array or object parameter; the text is parsed as JSON and
 *   stays raw.
 * - `string`: the text stays a string (or becomes a number, boolean or
 *   null); decoded when fully escaped.
 * - `untyped`: no schema covers the parameter; the coercion parses text
 *   that looks like a JSON array or object, so that stays raw, and any
 *   other text is decoded when fully escaped.
 */
export type Qwen3CoderParamValueKind = "json" | "string" | "untyped";

export type Qwen3CoderParamValueKindOf = (
  paramName: string
) => Qwen3CoderParamValueKind;

const MAX_SCHEMA_DEPTH = 16;
const SCHEMA_BRANCH_KEYS = ["anyOf", "oneOf", "allOf"] as const;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Whether the coercion may read a string under `schema` as JSON: an array
 * or object type, also as one branch of a union (`anyOf`, nullable types).
 */
function schemaReadsJsonText(schema: unknown, depth = 0): boolean {
  const type = getSchemaType(schema);
  if (type === "array" || type === "object") {
    return true;
  }
  const unwrapped = unwrapJsonSchema(schema);
  if (!isRecord(unwrapped) || depth >= MAX_SCHEMA_DEPTH) {
    return false;
  }
  return SCHEMA_BRANCH_KEYS.some((key) => {
    const branches = unwrapped[key];
    return (
      Array.isArray(branches) &&
      branches.some((branch) => schemaReadsJsonText(branch, depth + 1))
    );
  });
}

/** Mirrors the coercion's per-key schema lookup (coerceValueForKey). */
function paramValueKind(
  schema: Record<string, unknown>,
  paramName: string
): Qwen3CoderParamValueKind {
  const declared: unknown[] = [];
  const { properties } = schema;
  if (isRecord(properties) && Object.hasOwn(properties, paramName)) {
    declared.push(properties[paramName]);
  }
  declared.push(
    ...getPatternSchemasForKey(schema.patternProperties, paramName)
  );
  if (declared.length === 0) {
    const additional = schema.additionalProperties;
    if (typeof additional === "boolean") {
      return "string";
    }
    if (!isRecord(additional)) {
      return "untyped";
    }
    declared.push(additional);
  }
  return declared.some((propertySchema) => schemaReadsJsonText(propertySchema))
    ? "json"
    : "string";
}

/** For a call whose tool (or its input schema) is unknown. */
export const untypedParamValueKind: Qwen3CoderParamValueKindOf = () =>
  "untyped";

/** The value kind of each parameter of `toolName`, by its input schema. */
export function createQwen3CoderParamValueKindOf(
  toolName: string | null | undefined,
  tools: LanguageModelV4FunctionTool[]
): Qwen3CoderParamValueKindOf {
  const tool = toolName ? tools.find((t) => t.name === toolName) : undefined;
  const schema = unwrapJsonSchema(tool?.inputSchema);
  if (!isRecord(schema)) {
    return untypedParamValueKind;
  }
  const kinds = new Map<string, Qwen3CoderParamValueKind>();
  return (paramName) => {
    let kind = kinds.get(paramName);
    if (kind === undefined) {
      kind = paramValueKind(schema, paramName);
      kinds.set(paramName, kind);
    }
    return kind;
  };
}

/** Text the coercion parses as JSON when no schema covers the parameter. */
function looksLikeJsonText(text: string): boolean {
  const trimmed = text.trim();
  if (
    !(
      (trimmed.startsWith("{") && trimmed.endsWith("}")) ||
      (trimmed.startsWith("[") && trimmed.endsWith("]"))
    )
  ) {
    return false;
  }
  try {
    JSON.parse(trimmed);
    return true;
  } catch {
    return false;
  }
}

/**
 * A complete value's text, decoded when it is a string the model XML-escaped
 * as a whole. Runs before CDATA unwrapping: a value holding `<![CDATA[`
 * holds a `<`, so it is never decoded and CDATA content stays verbatim.
 */
export function decodeQwen3CoderParamValueText(
  kind: Qwen3CoderParamValueKind,
  text: string
): string {
  if (kind === "json" || (kind === "untyped" && looksLikeJsonText(text))) {
    return text;
  }
  return decodeIfFullyXmlEscaped(text);
}

/**
 * For a value still streaming in (`kind` not `json`), the prefix the final
 * value is sure to start with, whether it ends up decoded or raw. A `<` with
 * no `>` after it may still turn into the markup that ends the value
 * (`</parameter`, `<tool_call`), so it does not show the value is raw yet.
 */
export function stableQwen3CoderParamValuePrefix(partial: string): string {
  const open = partial.indexOf("<", partial.lastIndexOf(">") + 1);
  const settled = open === -1 ? partial : partial.slice(0, open);
  const prefix = stableFullyXmlEscapedPrefix(settled);
  return prefix.length < settled.length ? prefix : partial;
}
