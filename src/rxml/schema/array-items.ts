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
function itemSchemaAt(arraySchema: unknown, index: number): unknown {
  const record = arraySchemaRecord(arraySchema);
  const prefix = record?.prefixItems;
  return Array.isArray(prefix) && index < prefix.length
    ? prefix[index]
    : record?.items;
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

/** Property names an object item schema declares. */
function declaredItemProperties(itemSchema: unknown): Set<string> {
  const properties = asRecord(
    asRecord(unwrapJsonSchema(itemSchema))?.properties
  );
  return new Set(properties ? Object.keys(properties) : []);
}

/**
 * The key of `value` when it is a wrapper around array items: its only key
 * is `item`, or a name the item schema does not declare (`<edit>`,
 * `<object>`, `<array>`) while the item schema is primitive or declares its
 * properties. A single key the items could hold is an item, not a wrapper.
 * The outermost `<item>` is always a wrapper (formatToolCall writes one per
 * item); inside it, an `<item>` the object items declare is their property.
 */
function itemWrapperKey(
  value: unknown,
  itemSchema: unknown,
  outermost: boolean
): string | undefined {
  const record = asRecord(value);
  const keys = record ? Object.keys(record) : [];
  if (keys.length !== 1) {
    return;
  }
  const [key] = keys;
  const itemType = getSchemaType(itemSchema);
  if (itemType === "object") {
    const declared = declaredItemProperties(itemSchema);
    if (key === "item") {
      return outermost || !declared.has(key) ? key : undefined;
    }
    return declared.size > 0 && !declared.has(key) ? key : undefined;
  }
  if (key === "item") {
    return key;
  }
  return itemType === undefined ? undefined : key;
}

/**
 * Items of an array property whose element wraps them in one repeated child
 * element (`<item>`, `<edit>`, `<object>`, or nested wrappers such as
 * `<array><object>…</object></array>`), or undefined when `value` is not
 * such a wrapper. A single wrapped item is still a one-item array.
 */
export function readWrappedArrayItems(
  value: unknown,
  arraySchema: unknown,
  textNodeName: string
): unknown[] | undefined {
  const itemSchema = getArrayItemSchema(arraySchema);
  let current = value;
  let key = itemWrapperKey(current, itemSchema, true);
  if (key === undefined) {
    return;
  }
  while (key !== undefined) {
    current = (current as Record<string, unknown>)[key];
    if (Array.isArray(current)) {
      break;
    }
    key = itemWrapperKey(current, itemSchema, false);
  }
  const items = Array.isArray(current) ? current : [current];
  // Tuple items are read with their own schema: a string `01` stays `01`.
  return items.map((item, index) =>
    readItem(item, itemSchemaAt(arraySchema, index), textNodeName)
  );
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
