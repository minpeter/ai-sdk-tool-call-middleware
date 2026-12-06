/**
 * Array and object container schemas, including nullable ones.
 */

import { getSchemaType, unwrapJsonSchema } from "../../schema-coerce";
import { nullableBranch } from "../../schema-coerce/nullable";

export function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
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

/** "array" or "object" when `schema` (or its nullable branch) is one. */
export function containerType(schema: unknown): "array" | "object" | undefined {
  const direct = getSchemaType(schema);
  if (direct === "array" || direct === "object") {
    return direct;
  }
  const unwrapped = asRecord(unwrapJsonSchema(schema));
  const branch = unwrapped ? nullableBranch(unwrapped) : undefined;
  const branchType = branch === undefined ? undefined : getSchemaType(branch);
  return branchType === "array" || branchType === "object"
    ? branchType
    : undefined;
}

/**
 * The schema of property `name` of an object schema, or of a nullable
 * object's object branch.
 */
export function objectPropertySchema(
  objectSchema: unknown,
  name: string
): unknown {
  let record = asRecord(unwrapJsonSchema(objectSchema));
  if (
    record &&
    record.properties === undefined &&
    record.additionalProperties === undefined
  ) {
    const branch = nullableBranch(record);
    if (branch !== undefined) {
      record = asRecord(unwrapJsonSchema(branch));
    }
  }
  const properties = asRecord(record?.properties);
  if (properties && Object.hasOwn(properties, name)) {
    return properties[name];
  }
  return asRecord(record?.additionalProperties);
}
