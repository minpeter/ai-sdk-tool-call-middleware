import { isNullOnlySchema, schemaAllowsStringType } from "./nullable";
import {
  getSchemaType,
  schemaIsUnconstrained,
  unwrapJsonSchema,
} from "./schema-introspection";

const MAX_SCORE_DEPTH = 6;

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function matchesExpectedJsonType(
  value: unknown,
  expectedType: string
): boolean {
  switch (expectedType) {
    case "object":
      return isPlainRecord(value);
    case "array":
      return Array.isArray(value);
    case "string":
      return typeof value === "string";
    case "boolean":
      return typeof value === "boolean";
    case "integer":
      return typeof value === "number" && Number.isInteger(value);
    case "number":
      return typeof value === "number" && Number.isFinite(value);
    case "null":
      return value === null;
    default:
      return true;
  }
}

function matchesSchemaTypeConstraint(
  value: unknown,
  typeKeyword: unknown
): boolean {
  if (typeof typeKeyword === "string") {
    return matchesExpectedJsonType(value, typeKeyword);
  }
  if (Array.isArray(typeKeyword)) {
    return typeKeyword.some(
      (entry) =>
        typeof entry === "string" && matchesExpectedJsonType(value, entry)
    );
  }
  return true;
}

function scoreRequiredKeys(
  record: Record<string, unknown>,
  required: unknown
): number {
  if (!Array.isArray(required)) {
    return 0;
  }
  let score = 0;
  for (const key of required) {
    if (typeof key !== "string") {
      continue;
    }
    if (!Object.hasOwn(record, key)) {
      return -1;
    }
    score += 10;
  }
  return score;
}

function hasDisallowedExtraKey(
  record: Record<string, unknown>,
  schema: Record<string, unknown>,
  properties: Record<string, unknown> | undefined
): boolean {
  if (
    !(
      schema.additionalProperties === false &&
      properties &&
      !asRecord(schema.patternProperties)
    )
  ) {
    return false;
  }
  return Object.keys(record).some((key) => !Object.hasOwn(properties, key));
}

function scoreObjectProperties(
  record: Record<string, unknown>,
  schema: Record<string, unknown>,
  depth: number
): number {
  const reqScore = scoreRequiredKeys(record, schema.required);
  if (reqScore < 0) {
    return -1;
  }
  const properties = asRecord(schema.properties);
  if (hasDisallowedExtraKey(record, schema, properties)) {
    return -1;
  }

  let score =
    5 +
    reqScore +
    (schema.additionalProperties === false && properties ? 2 : 0);
  if (!properties) {
    return score;
  }
  for (const [key, propSchema] of Object.entries(properties)) {
    if (!Object.hasOwn(record, key)) {
      continue;
    }
    const propScore = scoreBranchMatch(record[key], propSchema, depth + 1);
    if (propScore < 0) {
      return -1;
    }
    score += propScore;
  }
  return score;
}

function scoreArrayItems(
  items: unknown[],
  schema: Record<string, unknown>,
  depth: number
): number {
  let score = 5;
  if (schema.items !== undefined && !Array.isArray(schema.items)) {
    for (const item of items) {
      const itemScore = scoreBranchMatch(item, schema.items, depth + 1);
      if (itemScore < 0) {
        return -1;
      }
      score += Math.min(itemScore, 5);
    }
  }
  return score;
}

function scoreCombinatorBranches(
  value: unknown,
  schema: Record<string, unknown>,
  depth: number
): number {
  let score = 0;
  for (const key of ["anyOf", "oneOf"] as const) {
    const branches = schema[key];
    if (!Array.isArray(branches) || branches.length === 0) {
      continue;
    }
    let best = -1;
    for (const branch of branches) {
      const candidate = scoreBranchMatch(value, branch, depth + 1);
      if (candidate > best) {
        best = candidate;
      }
    }
    if (best < 0) {
      return -1;
    }
    score += best;
  }
  if (Array.isArray(schema.allOf) && schema.allOf.length > 0) {
    for (const branch of schema.allOf) {
      const candidate = scoreBranchMatch(value, branch, depth + 1);
      if (candidate < 0) {
        return -1;
      }
      score += candidate;
    }
  }
  return score;
}

function scoreStructuredBranch(
  value: unknown,
  s: Record<string, unknown>,
  depth: number
): number {
  const inferredType = getSchemaType(s);
  if (inferredType === "object") {
    return isPlainRecord(value) ? scoreObjectProperties(value, s, depth) : -1;
  }
  if (inferredType === "array") {
    return Array.isArray(value) ? scoreArrayItems(value, s, depth) : -1;
  }
  return 0;
}

function scoreBranchMatch(value: unknown, branch: unknown, depth = 0): number {
  if (depth > MAX_SCORE_DEPTH) {
    return 0;
  }
  const unwrapped = unwrapJsonSchema(branch);
  if (unwrapped === false) {
    return -1;
  }
  if (schemaIsUnconstrained(unwrapped)) {
    return 1;
  }
  const s = asRecord(unwrapped);
  if (!s) {
    return 0;
  }
  if ("const" in s) {
    return Object.is(value, s.const) ? 20 : -1;
  }
  if (Array.isArray(s.enum)) {
    return s.enum.some((entry) => Object.is(value, entry)) ? 12 : -1;
  }
  if ("type" in s && !matchesSchemaTypeConstraint(value, s.type)) {
    return -1;
  }

  const structScore = scoreStructuredBranch(value, s, depth);
  if (structScore < 0) {
    return -1;
  }
  const combScore = scoreCombinatorBranches(value, s, depth);
  if (combScore < 0) {
    return -1;
  }
  return ("type" in s ? 3 : 0) + structScore + combScore;
}

function branchAcceptsRawString(
  value: string,
  branch: unknown,
  seen = new Set<object>()
): boolean {
  const unwrapped = unwrapJsonSchema(branch);
  if (unwrapped === false || isNullOnlySchema(unwrapped)) {
    return false;
  }
  if (schemaIsUnconstrained(unwrapped)) {
    return true;
  }
  if (!schemaAllowsStringType(unwrapped)) {
    return false;
  }
  const s = asRecord(unwrapped);
  if (!s || seen.has(s)) {
    return true;
  }
  const nextSeen = new Set(seen);
  nextSeen.add(s);
  if ("const" in s) {
    return s.const === value;
  }
  if (Array.isArray(s.enum)) {
    return s.enum.includes(value);
  }
  if (
    Array.isArray(s.allOf) &&
    s.allOf.length > 0 &&
    !s.allOf.every((candidate) =>
      branchAcceptsRawString(value, candidate, nextSeen)
    )
  ) {
    return false;
  }
  for (const key of ["anyOf", "oneOf"] as const) {
    const list = s[key];
    if (
      Array.isArray(list) &&
      list.length > 0 &&
      !list.some((candidate) =>
        branchAcceptsRawString(value, candidate, nextSeen)
      )
    ) {
      return false;
    }
  }
  return true;
}

function collectUnionBranches(schema: Record<string, unknown>): unknown[] {
  const branches: unknown[] = [];
  for (const key of ["anyOf", "oneOf"] as const) {
    const list = schema[key];
    if (Array.isArray(list)) {
      for (const entry of list) {
        const unwrapped = unwrapJsonSchema(entry);
        if (unwrapped !== false && !isNullOnlySchema(unwrapped)) {
          branches.push(entry);
        }
      }
    }
  }
  return branches;
}

/**
 * Coerce a value against `anyOf`/`oneOf` union branches when the outer schema
 * has no direct `type` (e.g. Zod `z.union([objA, objB])`). Preserves raw
 * strings when any branch already accepts that string as-is, and selects the
 * highest-scoring matching branch (preferring `const`/`enum`/`required`
 * discriminators) for structured strings, objects, arrays, and primitives.
 */
export function coerceByUnionSchemas(
  value: unknown,
  schema: Record<string, unknown>,
  coerceBranch: (val: unknown, branch: unknown, seen: Set<object>) => unknown,
  seen: Set<object>
): unknown {
  const branches = collectUnionBranches(schema);
  if (branches.length === 0) {
    return value;
  }

  if (
    typeof value === "string" &&
    branches.some((branch) => branchAcceptsRawString(value, branch))
  ) {
    return value;
  }

  let bestScore = -1;
  let bestValue: unknown = value;
  let hasBest = false;
  let fallbackValue: unknown = value;
  let hasFallback = false;

  for (const branch of branches) {
    const unwrappedBranch = unwrapJsonSchema(branch);
    if (isPlainRecord(unwrappedBranch) && seen.has(unwrappedBranch)) {
      continue;
    }
    const coerced = coerceBranch(value, branch, new Set(seen));
    const score = scoreBranchMatch(coerced, branch);
    if (score >= 0 && (!hasBest || score > bestScore)) {
      bestScore = score;
      bestValue = coerced;
      hasBest = true;
    } else if (!hasFallback && typeof value === "string" && coerced !== value) {
      const branchType = getSchemaType(branch);
      if (branchType && matchesExpectedJsonType(coerced, branchType)) {
        fallbackValue = coerced;
        hasFallback = true;
      }
    }
  }

  if (hasBest) {
    return bestValue;
  }
  return hasFallback ? fallbackValue : value;
}
