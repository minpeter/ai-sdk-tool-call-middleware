/**
 * Array and object container schemas, including nullable ones.
 */

import { getSchemaType, unwrapJsonSchema } from "../../schema-coerce";
import { isNullOnlySchema, nullableBranch } from "../../schema-coerce/nullable";

export function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function collectNonNullUnionBranches(
  record: Record<string, unknown>
): unknown[] {
  const out: unknown[] = [];
  for (const key of ["anyOf", "oneOf"] as const) {
    const branches = record[key];
    if (!Array.isArray(branches)) {
      continue;
    }
    for (const branch of branches) {
      const unwrapped = unwrapJsonSchema(branch);
      if (unwrapped !== false && !isNullOnlySchema(unwrapped)) {
        out.push(branch);
      }
    }
  }
  return out;
}

function collectArrayItemSchemas(
  arraySchema: unknown,
  index: number | undefined,
  out: unknown[],
  seen: Set<object>
): void {
  const record = asRecord(unwrapJsonSchema(arraySchema));
  if (!record || seen.has(record)) {
    return;
  }
  seen.add(record);

  if (
    index !== undefined &&
    Array.isArray(record.prefixItems) &&
    index < record.prefixItems.length
  ) {
    out.push(record.prefixItems[index]);
    return;
  }
  if (record.items !== undefined) {
    out.push(record.items);
    return;
  }

  const branch = nullableBranch(record);
  if (branch !== undefined) {
    collectArrayItemSchemas(branch, index, out, seen);
    return;
  }

  for (const candidate of collectNonNullUnionBranches(record)) {
    collectArrayItemSchemas(candidate, index, out, new Set(seen));
  }

  if (Array.isArray(record.allOf)) {
    for (const candidate of record.allOf) {
      collectArrayItemSchemas(candidate, index, out, new Set(seen));
    }
  }
}

function mergeCollectedSchemas(matched: unknown[]): unknown {
  if (matched.length === 0) {
    return undefined;
  }
  return matched.length === 1 ? matched[0] : { anyOf: matched };
}

/**
 * The `items` schema of an array schema, or of a nullable / union array
 * schema (`prefixItems` are left to coercion).
 */
export function getArrayItemSchema(arraySchema: unknown): unknown {
  const matched: unknown[] = [];
  collectArrayItemSchemas(arraySchema, undefined, matched, new Set());
  return mergeCollectedSchemas(matched);
}

/** The schema of the item at `index`: its `prefixItems` entry, or `items`. */
export function itemSchemaAt(arraySchema: unknown, index: number): unknown {
  const matched: unknown[] = [];
  collectArrayItemSchemas(arraySchema, index, matched, new Set());
  return mergeCollectedSchemas(matched);
}

function commonUnionContainerType(
  unionBranches: unknown[],
  seen: Set<object>
): "array" | "object" | undefined {
  let common: "array" | "object" | undefined;
  for (const candidate of unionBranches) {
    const candidateType = containerType(candidate, new Set(seen));
    if (!candidateType) {
      return;
    }
    if (common === undefined) {
      common = candidateType;
    } else if (common !== candidateType) {
      return;
    }
  }
  return common;
}

/** "array" or "object" when `schema` (or all its non-null union branches) is one. */
export function containerType(
  schema: unknown,
  seen = new Set<object>()
): "array" | "object" | undefined {
  const direct = getSchemaType(schema);
  if (direct === "array" || direct === "object") {
    return direct;
  }
  const unwrapped = asRecord(unwrapJsonSchema(schema));
  if (!unwrapped || seen.has(unwrapped)) {
    return;
  }
  seen.add(unwrapped);

  const branch = nullableBranch(unwrapped);
  if (branch !== undefined) {
    return containerType(branch, seen);
  }

  const unionBranches = collectNonNullUnionBranches(unwrapped);
  if (unionBranches.length > 0) {
    return commonUnionContainerType(unionBranches, seen);
  }

  if (Array.isArray(unwrapped.allOf)) {
    for (const candidate of unwrapped.allOf) {
      const candidateType = containerType(candidate, new Set(seen));
      if (candidateType) {
        return candidateType;
      }
    }
  }
}

function collectObjectPropertySchemas(
  objectSchema: unknown,
  name: string,
  out: unknown[],
  seen: Set<object>
): void {
  const record = asRecord(unwrapJsonSchema(objectSchema));
  if (!record || seen.has(record)) {
    return;
  }
  seen.add(record);

  const properties = asRecord(record.properties);
  if (properties && Object.hasOwn(properties, name)) {
    out.push(properties[name]);
    return;
  }

  const branch = nullableBranch(record);
  if (branch !== undefined) {
    collectObjectPropertySchemas(branch, name, out, seen);
    if (out.length > 0) {
      return;
    }
  }

  const unionBranches = collectNonNullUnionBranches(record);
  if (unionBranches.length > 0) {
    for (const candidate of unionBranches) {
      collectObjectPropertySchemas(candidate, name, out, new Set(seen));
    }
    if (out.length > 0) {
      return;
    }
  }

  if (Array.isArray(record.allOf)) {
    for (const candidate of record.allOf) {
      collectObjectPropertySchemas(candidate, name, out, new Set(seen));
    }
    if (out.length > 0) {
      return;
    }
  }

  const additional = asRecord(record.additionalProperties);
  if (additional) {
    out.push(additional);
  }
}

/**
 * The schema of property `name` of an object schema, or of a nullable /
 * union (`anyOf`/`oneOf`/`allOf`) object schema's matching branches.
 */
export function objectPropertySchema(
  objectSchema: unknown,
  name: string
): unknown {
  const matched: unknown[] = [];
  collectObjectPropertySchemas(objectSchema, name, matched, new Set<object>());
  if (matched.length === 0) {
    return;
  }
  if (matched.length === 1) {
    return matched[0];
  }
  return { anyOf: matched };
}
