/**
 * Schema-directed reading of array and object property values.
 */

import { getSchemaType, unwrapJsonSchema } from "../../schema-coerce";
import { nullableBranch } from "../../schema-coerce/nullable";
import { escapeRegExp } from "../../shared/regex";
import { processItemValue } from "../core/parse-preprocessing";
import { scanTopLevelElements } from "../core/top-level-elements";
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

/** "array" or "object" when `schema` (or its nullable branch) is one. */
function containerType(schema: unknown): "array" | "object" | undefined {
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

const jsonStartPatternCache = new Map<string, RegExp>();

/** Cheap pre-check: some `<name>` element's content starts like JSON. */
function startsWithJson(xml: string, name: string): boolean {
  if (!xml.includes(`<${name}`)) {
    return false;
  }
  let pattern = jsonStartPatternCache.get(name);
  if (!pattern) {
    pattern = new RegExp(`<${escapeRegExp(name)}\\s*>\\s*[[{]`);
    jsonStartPatternCache.set(name, pattern);
  }
  return pattern.test(xml);
}

function jsonMatchesContainer(
  value: unknown,
  type: "array" | "object"
): boolean {
  return type === "array"
    ? Array.isArray(value)
    : asRecord(value) !== undefined;
}

/**
 * Top-level array/object properties written as JSON text, such as
 * `<edits>[{"oldText": "…"}]</edits>`: when the element holds a JSON value of
 * the schema's type and nothing else, that value is used as is, with no XML
 * processing of its contents (markup, entities and CDATA inside its strings
 * stay as written). Returns those values and the XML without the elements.
 */
export function extractJsonContainerProperties(
  xml: string,
  schema: unknown,
  rawTextNames: ReadonlySet<string>
): { values: Map<string, unknown>; xml: string } {
  const values = new Map<string, unknown>();
  const properties = asRecord(asRecord(unwrapJsonSchema(schema))?.properties);
  if (!(properties && (xml.includes("[") || xml.includes("{")))) {
    return { values, xml };
  }
  const types = new Map<string, "array" | "object">();
  for (const [name, propertySchema] of Object.entries(properties)) {
    const type = containerType(propertySchema);
    if (type) {
      types.set(name, type);
    }
  }
  if (![...types.keys()].some((name) => startsWithJson(xml, name))) {
    return { values, xml };
  }

  const { elements } = scanTopLevelElements(xml, {
    rawTextNames,
    jsonNames: new Set(types.keys()),
  });
  const occurrences = new Map<string, number>();
  for (const element of elements) {
    occurrences.set(element.name, (occurrences.get(element.name) ?? 0) + 1);
  }
  let rest = "";
  let cursor = 0;
  for (const element of elements) {
    const type = types.get(element.name);
    if (
      type === undefined ||
      element.json === undefined ||
      occurrences.get(element.name) !== 1 ||
      !jsonMatchesContainer(element.json, type)
    ) {
      continue;
    }
    values.set(element.name, element.json);
    rest += xml.slice(cursor, element.start);
    cursor = element.end;
  }
  return values.size === 0
    ? { values, xml }
    : { values, xml: rest + xml.slice(cursor) };
}
