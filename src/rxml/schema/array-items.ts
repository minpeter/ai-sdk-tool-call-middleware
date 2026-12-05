/**
 * Schema-directed reading of array and object property values.
 */

import { getSchemaType, unwrapJsonSchema } from "../../schema-coerce";
import { processItemValue } from "../core/parse-preprocessing";
import { getPropertySchema, isStringValueSchema } from "./coercion";

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

/** The `items` schema of an array schema (`prefixItems` are left to coercion). */
export function getArrayItemSchema(arraySchema: unknown): unknown {
  return asRecord(unwrapJsonSchema(arraySchema))?.items;
}

function readItem(
  item: unknown,
  itemSchema: unknown,
  textNodeName: string
): unknown {
  if (!isStringValueSchema(itemSchema)) {
    return processItemValue(item, textNodeName);
  }
  // String items keep their text as written (CDATA keeps edge whitespace).
  const record = asRecord(item);
  if (record && Object.hasOwn(record, textNodeName)) {
    return record[textNodeName];
  }
  return item;
}

/**
 * Items of an array property written with `<item>` wrappers. A single
 * `<item>` is still a one-item array.
 */
export function readItemWrappedArray(
  wrapped: unknown,
  arraySchema: unknown,
  textNodeName: string
): unknown[] {
  const itemSchema = getArrayItemSchema(arraySchema);
  const items = Array.isArray(wrapped) ? wrapped : [wrapped];
  return items.map((item) => readItem(item, itemSchema, textNodeName));
}

function isBlankString(value: unknown): boolean {
  return typeof value === "string" && value.trim() === "";
}

/**
 * Reads an empty element as an empty container where the schema expects one:
 * `{}` for an object, `[]` for an array, at any depth.
 */
export function fillEmptyContainers(value: unknown, schema: unknown): unknown {
  const schemaType = getSchemaType(schema);
  if (schemaType === "object") {
    if (isBlankString(value)) {
      return {};
    }
    const record = asRecord(value);
    if (record) {
      for (const key of Object.keys(record)) {
        const propertySchema = getPropertySchema(schema, key);
        if (propertySchema !== undefined) {
          record[key] = fillEmptyContainers(record[key], propertySchema);
        }
      }
    }
    return value;
  }
  if (schemaType === "array") {
    if (isBlankString(value)) {
      return [];
    }
    const itemSchema = getArrayItemSchema(schema);
    if (Array.isArray(value) && itemSchema !== undefined) {
      return value.map((item) => fillEmptyContainers(item, itemSchema));
    }
  }
  return value;
}
