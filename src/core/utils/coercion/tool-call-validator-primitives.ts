import { isIPv6 } from "node:net";
import { compileSafePatternPropertyRegex } from "../../../schema-coerce";
import { canonicalJsonStringify } from "../../../shared/canonical-json";

export type ToolCallValidationMode = "off" | "warn" | "reject";

export interface ToolCallValidationIssue {
  code: string;
  message: string;
  path: string;
  retryable: boolean;
  retryHint?: string;
}

export interface ToolCallValidationResult {
  issues: ToolCallValidationIssue[];
  valid: boolean;
}

export interface ValidateToolCallOptions {
  checkFormats?: boolean;
  maxDepth?: number;
}

const ISO_DATE_RE = /^\d{4}-(?:0[1-9]|1[0-2])-(?:0[1-9]|[12]\d|3[01])$/;
const ISO_TIME_RE =
  /^(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d+)?(?:Z|[+-](?:[01]\d|2[0-3]):[0-5]\d)$/i;
const ISO_DATE_TIME_RE =
  /^\d{4}-(?:0[1-9]|1[0-2])-(?:0[1-9]|[12]\d|3[01])[Tt](?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d+)?(?:Z|[+-](?:[01]\d|2[0-3]):[0-5]\d)$/;
const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const IPV4_RE =
  /^(?:(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)\.){3}(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)$/;
const HOSTNAME_RE =
  /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)*[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i;

export function isPlainRecord(
  value: unknown
): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function formatValidationPath(
  base: string,
  segment: string | number
): string {
  if (typeof segment === "number") {
    return `${base}[${segment}]`;
  }
  return base === "$" ? `$.${segment}` : `${base}.${segment}`;
}

export function deepJsonEqual(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) {
    return true;
  }
  if (typeof a === "number" && typeof b === "number") {
    return a === b;
  }
  if (
    a === null ||
    b === null ||
    typeof a !== "object" ||
    typeof b !== "object"
  ) {
    return false;
  }
  return canonicalJsonStringify(a) === canonicalJsonStringify(b);
}

export function matchesJsonSchemaType(
  value: unknown,
  expectedType: string
): boolean {
  switch (expectedType) {
    case "null":
      return value === null;
    case "boolean":
      return typeof value === "boolean";
    case "string":
      return typeof value === "string";
    case "number":
      return typeof value === "number" && Number.isFinite(value);
    case "integer":
      return (
        typeof value === "number" &&
        Number.isFinite(value) &&
        Number.isInteger(value)
      );
    case "array":
      return Array.isArray(value);
    case "object":
      return isPlainRecord(value);
    default:
      return true;
  }
}

function validateCalendarDate(datePart: string): boolean {
  if (!ISO_DATE_RE.test(datePart)) {
    return false;
  }
  const [yStr, mStr, dStr] = datePart.split("-");
  const year = Number(yStr);
  const month = Number(mStr);
  const day = Number(dStr);
  const dt = new Date(Date.UTC(year, month - 1, day));
  return (
    dt.getUTCFullYear() === year &&
    dt.getUTCMonth() === month - 1 &&
    dt.getUTCDate() === day
  );
}

function matchesStringFormat(value: string, format: string): boolean {
  switch (format) {
    case "date":
      return validateCalendarDate(value);
    case "time":
      return ISO_TIME_RE.test(value);
    case "date-time":
      return (
        ISO_DATE_TIME_RE.test(value) && validateCalendarDate(value.slice(0, 10))
      );
    case "uuid":
      return UUID_RE.test(value);
    case "email":
      return value.length <= 254 && EMAIL_RE.test(value);
    case "ipv4":
      return IPV4_RE.test(value);
    case "ipv6":
      return isIPv6(value);
    case "hostname":
      return HOSTNAME_RE.test(value);
    case "uri":
      try {
        return new URL(value).protocol.length > 1;
      } catch {
        return false;
      }
    default:
      return true;
  }
}

function isMultipleOf(value: number, divisor: number): boolean {
  if (!Number.isFinite(divisor) || divisor <= 0) {
    return true;
  }
  const quotient = value / divisor;
  return Math.abs(quotient - Math.round(quotient)) < 1e-9;
}

export function validateStringKeywords(
  value: string,
  schema: Record<string, unknown>,
  path: string,
  issues: ToolCallValidationIssue[],
  checkFormats: boolean
): void {
  const codePointLength = [...value].length;
  if (
    typeof schema.minLength === "number" &&
    codePointLength < schema.minLength
  ) {
    issues.push({
      path,
      code: "MIN_LENGTH",
      message: `String length ${codePointLength} is less than minLength ${schema.minLength}.`,
      retryable: true,
      retryHint: `Provide a string of at least ${schema.minLength} characters.`,
    });
  }
  if (
    typeof schema.maxLength === "number" &&
    codePointLength > schema.maxLength
  ) {
    issues.push({
      path,
      code: "MAX_LENGTH",
      message: `String length ${codePointLength} exceeds maxLength ${schema.maxLength}.`,
      retryable: true,
      retryHint: `Shorten the string to at most ${schema.maxLength} characters.`,
    });
  }
  if (typeof schema.pattern === "string") {
    const regex = compileSafePatternPropertyRegex(schema.pattern);
    if (!regex) {
      issues.push({
        path,
        code: "UNSAFE_OR_INVALID_PATTERN",
        message: `Schema pattern "${schema.pattern}" was rejected as unsafe or invalid (fail-closed).`,
        retryable: false,
      });
    } else if (!regex.test(value)) {
      issues.push({
        path,
        code: "PATTERN_MISMATCH",
        message: `String does not match required pattern /${schema.pattern}/.`,
        retryable: true,
        retryHint: `Format the value to match /${schema.pattern}/.`,
      });
    }
  }
  if (
    checkFormats &&
    typeof schema.format === "string" &&
    !matchesStringFormat(value, schema.format)
  ) {
    issues.push({
      path,
      code: "INVALID_FORMAT",
      message: `String does not satisfy format "${schema.format}".`,
      retryable: true,
      retryHint: `Provide a valid ${schema.format} string.`,
    });
  }
}

export function validateNumberKeywords(
  value: number,
  schema: Record<string, unknown>,
  path: string,
  issues: ToolCallValidationIssue[]
): void {
  if (typeof schema.minimum === "number" && value < schema.minimum) {
    issues.push({
      path,
      code: "MINIMUM",
      message: `Value ${value} is less than minimum ${schema.minimum}.`,
      retryable: true,
      retryHint: `Use a number >= ${schema.minimum}.`,
    });
  }
  if (typeof schema.maximum === "number" && value > schema.maximum) {
    issues.push({
      path,
      code: "MAXIMUM",
      message: `Value ${value} exceeds maximum ${schema.maximum}.`,
      retryable: true,
      retryHint: `Use a number <= ${schema.maximum}.`,
    });
  }
  if (
    typeof schema.exclusiveMinimum === "number" &&
    value <= schema.exclusiveMinimum
  ) {
    issues.push({
      path,
      code: "EXCLUSIVE_MINIMUM",
      message: `Value ${value} must be strictly greater than ${schema.exclusiveMinimum}.`,
      retryable: true,
      retryHint: `Use a number > ${schema.exclusiveMinimum}.`,
    });
  }
  if (
    typeof schema.exclusiveMaximum === "number" &&
    value >= schema.exclusiveMaximum
  ) {
    issues.push({
      path,
      code: "EXCLUSIVE_MAXIMUM",
      message: `Value ${value} must be strictly less than ${schema.exclusiveMaximum}.`,
      retryable: true,
      retryHint: `Use a number < ${schema.exclusiveMaximum}.`,
    });
  }
  if (
    typeof schema.multipleOf === "number" &&
    !isMultipleOf(value, schema.multipleOf)
  ) {
    issues.push({
      path,
      code: "MULTIPLE_OF",
      message: `Value ${value} is not a multiple of ${schema.multipleOf}.`,
      retryable: true,
      retryHint: `Use a multiple of ${schema.multipleOf}.`,
    });
  }
}

function decodePathStep(
  node: unknown,
  segments: string[],
  index: number
): unknown {
  if (index >= segments.length || node === null || typeof node !== "object") {
    return node;
  }
  const segment = segments[index];
  if (segment === "[]") {
    return Array.isArray(node)
      ? node.map((item) => decodePathStep(item, segments, index + 1))
      : node;
  }
  if (!(isPlainRecord(node) && Object.hasOwn(node, segment))) {
    return node;
  }
  if (index === segments.length - 1) {
    if (node[segment] === null) {
      const clone: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(node)) {
        if (k !== segment) {
          clone[k] = v;
        }
      }
      return clone;
    }
    return node;
  }
  const decodedChild = decodePathStep(node[segment], segments, index + 1);
  return decodedChild === node[segment]
    ? node
    : { ...node, [segment]: decodedChild };
}

function stripPathPrefix(rawPath: string): string {
  if (rawPath.startsWith("$.")) {
    return rawPath.slice(2);
  }
  if (rawPath.startsWith("$")) {
    return rawPath.slice(1);
  }
  return rawPath;
}

export function getPrefixItems(
  schema: Record<string, unknown>
): unknown[] | undefined {
  if (Array.isArray(schema.prefixItems)) {
    return schema.prefixItems;
  }
  if (Array.isArray(schema.items)) {
    return schema.items;
  }
  return undefined;
}

export function getAllowedSchemaTypes(schemaType: unknown): string[] {
  if (Array.isArray(schemaType)) {
    return schemaType.filter((t): t is string => typeof t === "string");
  }
  if (typeof schemaType === "string") {
    return [schemaType];
  }
  return [];
}

export function describeValueType(value: unknown): string {
  if (value === null) {
    return "null";
  }
  if (Array.isArray(value)) {
    return "array";
  }
  return typeof value;
}

/**
 * Reversible decoder for wire `null` sentinels emitted for optional
 * non-nullable fields under strict-mode lowering (C04). Never mutates `args`.
 */
export function decodeNullSentinels<T>(
  args: T,
  nullSentinelPaths: readonly string[]
): T {
  let current: unknown = args;
  for (const rawPath of nullSentinelPaths) {
    const trimmed = stripPathPrefix(rawPath);
    if (!trimmed) {
      continue;
    }
    const segments = trimmed
      .replace(/\[\]/g, ".[]")
      .split(".")
      .filter((s) => s.length > 0);
    current = decodePathStep(current, segments, 0);
  }
  return current as T;
}
