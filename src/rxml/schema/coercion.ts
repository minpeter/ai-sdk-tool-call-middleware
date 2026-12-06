/**
 * Schema-aware type coercion for robust-xml
 * Integrates with the existing coercion system but adds XML-specific handling
 */

import {
  coerceBySchema as baseCoerceBySchema,
  getSchemaType,
  unwrapJsonSchema,
} from "../../schema-coerce";
import {
  isStringOrNullableStringSchema,
  nullableBranch,
} from "../../schema-coerce/nullable";
import { isPrototypeSensitiveKey } from "../../shared/prototype-keys";
import { decodedElementText, elementHasCdata } from "../core/element-text";
import type { RXMLNode } from "../core/types";
import { RXMLCoercionError } from "../errors/types";
import {
  containerType,
  itemSchemaAt,
  objectPropertySchema,
} from "./container-schema";

function assertSafeXmlObjectKey(key: string): void {
  if (isPrototypeSensitiveKey(key)) {
    throw new RXMLCoercionError(
      `RXML: Prototype-sensitive XML key "${key}" is not allowed.`
    );
  }
}

export function assertSafeXmlObjectKeysDeep(value: unknown): void {
  if (Array.isArray(value)) {
    for (const item of value) {
      assertSafeXmlObjectKeysDeep(item);
    }
    return;
  }
  if (value && typeof value === "object") {
    const record = value as Record<string, unknown>;
    for (const key of Object.keys(record)) {
      assertSafeXmlObjectKey(key);
      assertSafeXmlObjectKeysDeep(record[key]);
    }
  }
}

/**
 * Whether values of `schema` are strings read raw: `type: "string"`, a
 * nullable string (`["string", "null"]`, zod `.nullable()`), or a union whose
 * non-null branches are all strings.
 */
export function isStringValueSchema(schema: unknown): boolean {
  if (getSchemaType(schema) === "string") {
    return true;
  }
  const unwrapped = unwrapJsonSchema(schema);
  if (!unwrapped || typeof unwrapped !== "object" || Array.isArray(unwrapped)) {
    return false;
  }
  return isStringOrNullableStringSchema(unwrapped);
}

/**
 * Get property schema from a parent schema
 */
export function getPropertySchema(toolSchema: unknown, key: string): unknown {
  const unwrapped = unwrapJsonSchema(toolSchema);
  if (!unwrapped || typeof unwrapped !== "object") {
    return;
  }
  const u = unwrapped as Record<string, unknown>;
  const props = u.properties as Record<string, unknown> | undefined;
  if (props && Object.hasOwn(props, key)) {
    return (props as Record<string, unknown>)[key];
  }
}

/**
 * The schema of a child element: an item of an array (by position; an
 * element holding more elements around string items wraps them and keeps the
 * array's schema), or a property of an object.
 */
function childElementSchema(
  parentSchema: unknown,
  child: RXMLNode,
  index: number
): unknown {
  if (containerType(parentSchema) !== "array") {
    return objectPropertySchema(parentSchema, child.tagName);
  }
  const itemSchema = itemSchemaAt(parentSchema, index);
  if (
    isStringValueSchema(itemSchema) &&
    child.children.some((grandchild) => typeof grandchild !== "string")
  ) {
    return parentSchema;
  }
  return itemSchema;
}

/**
 * The value of an element given its own schema. Text read as a string value
 * is decoded when the model XML-escaped all of it (see `element-text`).
 */
function getNodeValue(
  node: RXMLNode,
  nodeSchema: unknown,
  textNodeName: string
): unknown {
  const { children } = node;
  if (children.length === 0) {
    return "";
  }
  if (children.length === 1 && typeof children[0] === "string") {
    const decoded = decodedElementText(node);
    return decoded !== undefined && isStringValueSchema(nodeSchema)
      ? decoded
      : children[0];
  }
  if (
    children.every((child): child is string => typeof child === "string") &&
    (isStringValueSchema(nodeSchema) || elementHasCdata(node))
  ) {
    return children.join("");
  }
  return processComplexContent(children, nodeSchema, textNodeName);
}

/**
 * Add attributes to value
 */
function addAttributesToValue(
  value: unknown,
  attributes: Record<string, string | null>,
  textNodeName: string
): unknown {
  if (Object.keys(attributes).length === 0) {
    return value;
  }

  if (typeof value === "string") {
    const valueResult = Object.create(null) as Record<string, unknown>;
    valueResult[textNodeName] = value;
    for (const [attrName, attrValue] of Object.entries(attributes)) {
      valueResult[`@_${attrName}`] = attrValue;
    }
    return valueResult;
  }

  if (value && typeof value === "object" && !Array.isArray(value)) {
    for (const [attrName, attrValue] of Object.entries(attributes)) {
      (value as Record<string, unknown>)[`@_${attrName}`] = attrValue;
    }
  }

  return value;
}

/**
 * Add value to result, handling duplicates
 */
function addToResult(
  result: Record<string, unknown>,
  tagName: string,
  value: unknown
): void {
  assertSafeXmlObjectKey(tagName);
  // An earlier empty element (value "") still counts as an occurrence.
  if (Object.hasOwn(result, tagName)) {
    if (!Array.isArray(result[tagName])) {
      result[tagName] = [result[tagName]];
    }
    (result[tagName] as unknown[]).push(value);
  } else {
    result[tagName] = value;
  }
}

/**
 * Convert TXML-style DOM to flat object structure for schema coercion
 */
export function domToObject(
  nodes: (RXMLNode | string)[],
  schema: unknown,
  textNodeName = "#text"
): Record<string, unknown> {
  const result = Object.create(null) as Record<string, unknown>;

  for (const node of nodes) {
    if (typeof node === "string") {
      continue;
    }

    const { tagName, attributes } = node;
    let value = getNodeValue(
      node,
      getPropertySchema(schema, tagName),
      textNodeName
    );
    value = addAttributesToValue(value, attributes, textNodeName);
    addToResult(result, tagName, value);
  }

  return result;
}

/**
 * Process child element node
 */
function processChildElement(
  child: RXMLNode,
  childSchema: unknown,
  textNodeName: string
): unknown {
  const childValue = getNodeValue(child, childSchema, textNodeName);
  return addAttributesToValue(childValue, child.attributes, textNodeName);
}

/**
 * Combine text and elements into result
 */
function combineContent(
  textContent: string[],
  elements: Record<string, unknown>,
  textNodeName: string
): unknown {
  const hasText = textContent.length > 0;
  const hasElements = Object.keys(elements).length > 0;

  if (hasText && hasElements) {
    return {
      [textNodeName]: textContent.join("").trim(),
      ...elements,
    };
  }

  if (hasText) {
    return textContent.join("").trim();
  }

  if (hasElements) {
    return elements;
  }

  return "";
}

/**
 * Process complex content (mixed text and elements)
 */
function processComplexContent(
  children: (RXMLNode | string)[],
  schema: unknown,
  textNodeName: string
): unknown {
  const textContent: string[] = [];
  const elements = Object.create(null) as Record<string, unknown>;

  let elementIndex = 0;
  for (const child of children) {
    if (typeof child === "string") {
      textContent.push(child);
    } else {
      const childValue = processChildElement(
        child,
        childElementSchema(schema, child, elementIndex),
        textNodeName
      );
      elementIndex += 1;
      addToResult(elements, child.tagName, childValue);
    }
  }

  return combineContent(textContent, elements, textNodeName);
}

/**
 * Coerce DOM object using schema information
 */
export function coerceDomBySchema(
  domObject: Record<string, unknown>,
  schema: unknown
): Record<string, unknown> {
  try {
    return baseCoerceBySchema(domObject, schema) as Record<string, unknown>;
  } catch (error) {
    // biome-ignore lint/style/useErrorCause: RXML errors carry the original error via their positional cause parameter.
    throw new RXMLCoercionError("Failed to coerce DOM object by schema", error);
  }
}

/**
 * Visit object schema properties
 */
function visitObjectProperties(
  props: Record<string, unknown>,
  collected: Set<string>,
  nonStringNames: Set<string>,
  visit: (s: unknown) => void
): void {
  for (const [key, propSchema] of Object.entries(props)) {
    if (isStringValueSchema(propSchema)) {
      collected.add(key);
    } else {
      nonStringNames.add(key);
      // Containers (also nullable ones) hold more string properties.
      visit(propSchema);
    }
  }
}

/**
 * Visit array schema items
 */
function visitArrayItems(
  u: Record<string, unknown>,
  nonStringNames: Set<string>,
  visit: (s: unknown) => void
): void {
  const items = u.items as unknown;
  const prefix = u.prefixItems as unknown[] | undefined;
  if (items === undefined && (!Array.isArray(prefix) || prefix.length === 0)) {
    // Untyped `{ type: "array" }` may serialize elements inside `<item>` wrappers.
    nonStringNames.add("item");
  }
  if (items) {
    if (!isStringValueSchema(items)) {
      // `<item>` wraps non-string elements in array serialization; shielding
      // `<item>` as a raw string leaf would swallow the whole element.
      nonStringNames.add("item");
    }
    visit(items);
  }
  if (Array.isArray(prefix)) {
    for (const item of prefix) {
      if (!isStringValueSchema(item)) {
        nonStringNames.add("item");
      }
      visit(item);
    }
  }
}

function visitCombinatorSchemas(
  u: Record<string, unknown>,
  visit: (s: unknown) => void
): void {
  const branch = nullableBranch(u);
  if (branch !== undefined) {
    visit(branch);
    return;
  }
  for (const key of ["anyOf", "oneOf", "allOf"] as const) {
    const branches = u[key];
    if (Array.isArray(branches)) {
      for (const candidate of branches) {
        visit(candidate);
      }
    }
  }
}

/**
 * Extract string-typed property names from schema
 */
export function getStringTypedProperties(schema: unknown): Set<string> {
  const collected = new Set<string>();
  const nonStringNames = new Set<string>();
  const seen = new Set<object>();

  const visit = (s: unknown): void => {
    const unwrapped = unwrapJsonSchema(s);
    if (!unwrapped || typeof unwrapped !== "object" || seen.has(unwrapped)) {
      return;
    }
    seen.add(unwrapped);
    const u = unwrapped as Record<string, unknown>;
    const type = getSchemaType(unwrapped);

    if (type === undefined) {
      visitCombinatorSchemas(u, visit);
    } else if (type === "object") {
      const props = u.properties as Record<string, unknown> | undefined;
      if (props && typeof props === "object") {
        visitObjectProperties(props, collected, nonStringNames, visit);
      }
      if (
        u.additionalProperties &&
        typeof u.additionalProperties === "object"
      ) {
        visit(u.additionalProperties);
      }
    } else if (type === "array") {
      visitArrayItems(u, nonStringNames, visit);
    }
  };

  visit(schema);
  for (const name of nonStringNames) {
    collected.delete(name);
  }
  return collected;
}

/**
 * Process array-like structures from XML
 */
export function processArrayContent(
  value: unknown,
  schema: unknown,
  textNodeName: string
): unknown {
  if (!Array.isArray(value)) {
    return value;
  }

  const schemaType = getSchemaType(schema);

  if (schemaType === "string") {
    // For string arrays, extract text content and take first item for duplicates
    return value.map((item) => {
      if (typeof item === "string") {
        return item.trim();
      }
      if (item && typeof item === "object" && textNodeName in item) {
        const textVal = (item as Record<string, unknown>)[textNodeName];
        return typeof textVal === "string" ? textVal.trim() : String(textVal);
      }
      return String(item);
    });
  }

  // For other types, process each item
  return value.map((item) => {
    if (typeof item === "string") {
      return item.trim();
    }
    if (item && typeof item === "object" && textNodeName in item) {
      const textVal = (item as Record<string, unknown>)[textNodeName];
      return typeof textVal === "string" ? textVal.trim() : textVal;
    }
    return item;
  });
}

/**
 * Handle indexed tuple structures (elements with numeric keys)
 */
export function processIndexedTuple(
  obj: Record<string, unknown>,
  textNodeName: string
): unknown[] {
  const keys = Object.keys(obj);
  const indices = keys.map((k) => Number.parseInt(k, 10)).sort((a, b) => a - b);
  const isValidTuple =
    indices[0] === 0 && indices.every((val, idx) => val === idx);

  if (!isValidTuple) {
    return [obj];
  }

  const sortedKeys = keys.sort(
    (a, b) => Number.parseInt(a, 10) - Number.parseInt(b, 10)
  );
  return sortedKeys.map((key) => {
    const item = obj[key];
    if (item && typeof item === "object" && textNodeName in item) {
      const textVal = (item as Record<string, unknown>)[textNodeName];
      return typeof textVal === "string" ? textVal.trim() : textVal;
    }
    return typeof item === "string" ? item.trim() : item;
  });
}
