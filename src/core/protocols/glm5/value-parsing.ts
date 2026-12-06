import { parse as parseRJSON } from "../../../rjson";
import {
  coerceBySchema,
  getSchemaType,
  unwrapJsonSchema,
} from "../../../schema-coerce";
import { isStringOrNullableStringSchema } from "../../../schema-coerce/nullable";
import { decodeIfFullyXmlEscaped } from "../../../shared/xml-escape";
import { toolCallInputHasSchemaAwarePrototypeSensitiveValue } from "../../utils/coercion/tool-call-coercion";
import { exceedsToolCallJsonNestingDepth } from "../../utils/security/json-nesting-depth";
import {
  hasPrototypeSensitiveStructuralKey,
  isPrototypeSensitiveArgumentKey,
} from "../../utils/security/prototype-sensitive-keys";
import type { Glm5StringBoundaryNormalization } from "./call-types";

const LEADING_LAYOUT_RE = /^\r?\n[ \t]*/;
const TRAILING_LAYOUT_RE = /\r?\n[ \t]*$/;
const BARE_CODE_REFERENCE_RE =
  /^[A-Za-z_$][\w$]*(?:(?:\.[A-Za-z_$][\w$]*)|(?:\[(?:\d+|"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*')\])|(?:\(\)))*$/;
const PROTOTYPE_REFERENCE_SEGMENT_RE =
  /(?:^|\.)(?:__proto__|constructor|prototype)(?=$|[.(])/;
const STRICT_JSON_OPTIONS = {
  duplicate: false,
  relaxed: false,
  tolerant: false,
} as const;
const RELAXED_JSON_OPTIONS = {
  duplicate: false,
  relaxed: true,
  tolerant: false,
} as const;

function isExplicitlyOpenObjectSchema(schema: unknown): boolean {
  const unwrapped = unwrapJsonSchema(schema);
  return (
    getSchemaType(unwrapped) === "object" &&
    typeof unwrapped === "object" &&
    unwrapped !== null &&
    !Array.isArray(unwrapped) &&
    (unwrapped as Record<string, unknown>).additionalProperties === true
  );
}

function isSafeBareObjectReference(value: string, schema: unknown): boolean {
  const candidate = value.trim();
  return (
    candidate.length > 0 &&
    candidate.length <= 512 &&
    isExplicitlyOpenObjectSchema(schema) &&
    BARE_CODE_REFERENCE_RE.test(candidate) &&
    !PROTOTYPE_REFERENCE_SEGMENT_RE.test(candidate) &&
    !toolCallInputHasSchemaAwarePrototypeSensitiveValue(candidate, schema)
  );
}

export function createGlm5Args(): Record<string, unknown> {
  return Object.create(null) as Record<string, unknown>;
}

function removeTrailingHighSurrogate(value: string): string {
  const last = value.charCodeAt(value.length - 1);
  return last >= 0xd8_00 && last <= 0xdb_ff ? value.slice(0, -1) : value;
}

function trimTrailingAsciiWhitespace(value: string): string {
  let end = value.length;
  while (end > 0) {
    const code = value.charCodeAt(end - 1);
    if (code === 32 || code === 9 || code === 10 || code === 13) {
      end -= 1;
    } else {
      break;
    }
  }
  return end === value.length ? value : value.slice(0, end);
}

export function normalizeGlm5StringValue(options: {
  complete: boolean;
  mode: Glm5StringBoundaryNormalization;
  value: string;
}): string {
  const { complete, mode } = options;
  let { value } = options;
  if (mode === "layout") {
    value = value.replace(LEADING_LAYOUT_RE, "");
    value = complete
      ? value.replace(TRAILING_LAYOUT_RE, "")
      : trimTrailingAsciiWhitespace(value);
  }
  return complete ? value : removeTrailingHighSurrogate(value);
}

export function isIncrementallyStreamableGlm5StringSchema(
  schema: unknown
): boolean {
  if (getSchemaType(schema) !== "string") {
    return false;
  }
  const unwrapped = unwrapJsonSchema(schema);
  if (!unwrapped || typeof unwrapped !== "object" || Array.isArray(unwrapped)) {
    return true;
  }
  const record = unwrapped as Record<string, unknown>;
  return !(Object.hasOwn(record, "const") || Array.isArray(record.enum));
}

export function safeAssignGlm5Arg(
  args: Record<string, unknown>,
  key: string,
  value: unknown,
  recoveries: string[]
): boolean {
  if (isPrototypeSensitiveArgumentKey(key)) {
    recoveries.push("rejected-prototype-sensitive-key");
    return false;
  }
  if (Object.hasOwn(args, key)) {
    recoveries.push("rejected-duplicate-key");
    return false;
  }
  if (hasPrototypeSensitiveStructuralKey(value)) {
    recoveries.push("rejected-prototype-sensitive-value");
    return false;
  }
  args[key] = value;
  return true;
}

type ParsedGlm5Value =
  | {
      /** The value is a string that was decoded from XML-escaped text. */
      decoded?: boolean;
      ok: true;
      recovery?:
        | "recovered-opaque-object-reference"
        | "recovered-relaxed-json-value";
      value: unknown;
    }
  | { ok: false };

function finalizeStructuredGlm5Value(
  parsed: unknown,
  propertySchema: unknown,
  recovery?: "recovered-relaxed-json-value"
): ParsedGlm5Value {
  const coerced = coerceBySchema(parsed, propertySchema);
  if (
    toolCallInputHasSchemaAwarePrototypeSensitiveValue(coerced, propertySchema)
  ) {
    return { ok: false };
  }
  return recovery
    ? { ok: true, recovery, value: coerced }
    : { ok: true, value: coerced };
}

function schemaAdmitsContainerType(
  schema: unknown,
  target: "object" | "array",
  seen = new Set<object>()
): boolean {
  const unwrapped = unwrapJsonSchema(schema);
  if (unwrapped === false) {
    return false;
  }
  if (!unwrapped || typeof unwrapped !== "object" || Array.isArray(unwrapped)) {
    return true;
  }
  const rec = unwrapped as Record<string, unknown>;
  if (seen.has(rec)) {
    return false;
  }
  seen.add(rec);
  const { type } = rec;
  if (
    type !== undefined &&
    type !== target &&
    !(Array.isArray(type) && type.includes(target))
  ) {
    return false;
  }
  if (
    Array.isArray(rec.allOf) &&
    rec.allOf.length > 0 &&
    !rec.allOf.every((b) => schemaAdmitsContainerType(b, target, new Set(seen)))
  ) {
    return false;
  }
  for (const key of ["anyOf", "oneOf"] as const) {
    const branches = rec[key];
    if (
      Array.isArray(branches) &&
      branches.length > 0 &&
      !branches.some((b) => schemaAdmitsContainerType(b, target, new Set(seen)))
    ) {
      return false;
    }
  }
  if (type !== undefined) {
    return true;
  }
  const inferred = getSchemaType(rec);
  return inferred === undefined || inferred === target;
}

function parseRelaxedGlm5Container(
  value: string,
  propertySchema: unknown
): ParsedGlm5Value {
  const isObjectContainer = value.startsWith("{") && value.endsWith("}");
  const isArrayContainer = value.startsWith("[") && value.endsWith("]");
  if (
    !(
      (isObjectContainer &&
        schemaAdmitsContainerType(propertySchema, "object")) ||
      (isArrayContainer && schemaAdmitsContainerType(propertySchema, "array"))
    )
  ) {
    return { ok: false };
  }
  try {
    const parsed = parseRJSON(value, RELAXED_JSON_OPTIONS);
    if (
      typeof parsed !== "object" ||
      parsed === null ||
      Array.isArray(parsed) !== isArrayContainer
    ) {
      return { ok: false };
    }
    return finalizeStructuredGlm5Value(
      parsed,
      propertySchema,
      "recovered-relaxed-json-value"
    );
  } catch {
    return { ok: false };
  }
}

function parseStructuredGlm5Value(
  value: string,
  propertySchema: unknown,
  allowRelaxedContainer = false
): ParsedGlm5Value {
  if (exceedsToolCallJsonNestingDepth(value)) {
    return { ok: false };
  }
  try {
    const parsed = parseRJSON(value, STRICT_JSON_OPTIONS);
    return finalizeStructuredGlm5Value(parsed, propertySchema);
  } catch {
    return allowRelaxedContainer
      ? parseRelaxedGlm5Container(value, propertySchema)
      : { ok: false };
  }
}

function checkedGlm5TextValue(
  value: unknown,
  decoded: boolean,
  propertySchema: unknown
): ParsedGlm5Value {
  if (
    toolCallInputHasSchemaAwarePrototypeSensitiveValue(value, propertySchema)
  ) {
    return { ok: false };
  }
  return decoded ? { decoded, ok: true, value } : { ok: true, value };
}

/**
 * A complete `<arg_value>`. A value that is not JSON is the model's text,
 * kept raw like the GLM chat template writes it, except that a value the
 * model XML-escaped as a whole (`i &lt;= 10`) is decoded; see
 * `decodeIfFullyXmlEscaped`. JSON values are never decoded.
 */
export function parseCompletedGlm5Value(
  rawValue: string,
  propertySchema: unknown,
  normalization: Glm5StringBoundaryNormalization,
  recoverOpaqueObjectReferences: boolean
): ParsedGlm5Value {
  const normalized = normalizeGlm5StringValue({
    complete: true,
    mode: normalization,
    value: rawValue,
  });
  const schemaType = getSchemaType(propertySchema);
  if (isStringOrNullableStringSchema(propertySchema)) {
    const decoded = decodeIfFullyXmlEscaped(normalized);
    return checkedGlm5TextValue(
      coerceBySchema(decoded, propertySchema),
      decoded !== normalized,
      propertySchema
    );
  }
  if (
    schemaType === "array" ||
    schemaType === "boolean" ||
    schemaType === "integer" ||
    schemaType === "null" ||
    schemaType === "number" ||
    schemaType === "object"
  ) {
    const parsed = parseStructuredGlm5Value(
      normalized.trim(),
      propertySchema,
      schemaType === "object" || schemaType === "array"
    );
    if (parsed.ok) {
      return parsed;
    }
    if (
      schemaType === "object" &&
      recoverOpaqueObjectReferences &&
      isSafeBareObjectReference(normalized, propertySchema)
    ) {
      return {
        ok: true,
        recovery: "recovered-opaque-object-reference",
        value: normalized.trim(),
      };
    }
    return { ok: false };
  }
  const trimmed = normalized.trim();
  if (
    (trimmed.startsWith("{") && trimmed.endsWith("}")) ||
    (trimmed.startsWith("[") && trimmed.endsWith("]"))
  ) {
    return parseStructuredGlm5Value(trimmed, propertySchema, true);
  }
  // With no single declared type, the value is a string unless it reads as
  // a number or a boolean; only a string is decoded.
  const coerced = coerceBySchema(normalized, propertySchema);
  if (typeof coerced !== "string") {
    return checkedGlm5TextValue(coerced, false, propertySchema);
  }
  const decoded = decodeIfFullyXmlEscaped(coerced);
  return checkedGlm5TextValue(decoded, decoded !== coerced, propertySchema);
}
