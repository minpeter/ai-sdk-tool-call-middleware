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

/** The array schema itself, or a nullable array's array branch. */
function arraySchemaRecord(
  arraySchema: unknown
): Record<string, unknown> | undefined {
  const record = asRecord(unwrapJsonSchema(arraySchema));
  if (
    !record ||
    record.items !== undefined ||
    record.prefixItems !== undefined
  ) {
    return record;
  }
  const branch = nullableBranch(record);
  return branch === undefined ? record : asRecord(unwrapJsonSchema(branch));
}

/**
 * The `items` schema of an array schema, or of a nullable array's array
 * branch (`prefixItems` are left to coercion).
 */
export function getArrayItemSchema(arraySchema: unknown): unknown {
  return arraySchemaRecord(arraySchema)?.items;
}

/** The schema of the item at `index`: its `prefixItems` entry, or `items`. */
export function itemSchemaAt(arraySchema: unknown, index: number): unknown {
  const record = arraySchemaRecord(arraySchema);
  const prefix = record?.prefixItems;
  return Array.isArray(prefix) && index < prefix.length
    ? prefix[index]
    : record?.items;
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
