import { coerceArrayValue, coerceStringToArray } from "./array-coercion";
import {
  parseLooseStructuredString,
  parseXmlChildrenValue,
} from "./loose-structured-string";
import {
  nullableBranch,
  schemaAllowsNull,
  schemaAllowsStringType,
} from "./nullable";
import {
  coercePrimitiveToString,
  coerceStringByEnumWhitespace,
  coerceStringToPrimitive,
  isPrimitiveMatchForSchemaType,
  isPrimitiveSchemaType,
  NUMERIC_REGEX,
} from "./primitive-coercion";
import { resolveSchemaRef } from "./ref-resolver";
import {
  compileSafePatternPropertyRegex as compileSafePattern,
  getPatternSchemasForKey,
} from "./safe-pattern-regex";
import {
  getSchemaType as getUnwrappedSchemaType,
  schemaIsUnconstrained as isSchemaUnconstrained,
  unwrapJsonSchema as unwrapSchema,
} from "./schema-introspection";
import {
  applyStrictRequiredKeyRename,
  getStrictObjectSchemaInfo,
} from "./strict-object-key-rename";
import { coerceByUnionSchemas } from "./union-coercion";

export { schemaAllowsNull } from "./nullable";
export {
  isExternalSchemaRef,
  resolveLocalJsonPointer,
  resolveSchemaRef,
} from "./ref-resolver";

export function unwrapJsonSchema(schema: unknown): unknown {
  return unwrapSchema(schema);
}

export function getSchemaType(schema: unknown): string | undefined {
  return getUnwrappedSchemaType(schema);
}

export function schemaIsUnconstrained(schema: unknown): boolean {
  return isSchemaUnconstrained(schema);
}

export function compileSafePatternPropertyRegex(
  pattern: string
): RegExp | null {
  return compileSafePattern(pattern);
}

function coerceValueForKey(
  value: unknown,
  key: string,
  unwrapped: Record<string, unknown>,
  rootSchema: unknown
): unknown {
  const schemas: unknown[] = [];
  const props = unwrapped.properties as Record<string, unknown> | undefined;
  if (props && Object.hasOwn(props, key)) {
    schemas.push(props[key]);
  }
  const patternSchemas = getPatternSchemasForKey(
    unwrapped.patternProperties,
    key
  );
  if (patternSchemas.length > 0) {
    schemas.push(...patternSchemas);
  }

  if (schemas.length > 0) {
    let out = value;
    for (const schema of schemas) {
      if (typeof schema === "boolean") {
        continue;
      }
      out = coerceBySchemaInternal(out, schema, new Set<object>(), rootSchema);
    }
    return out;
  }

  const additional = unwrapped.additionalProperties;
  if (
    additional &&
    typeof additional === "object" &&
    !Array.isArray(additional)
  ) {
    return coerceBySchemaInternal(
      value,
      additional,
      new Set<object>(),
      rootSchema
    );
  }
  if (additional === true || additional === false) {
    return value;
  }

  return coerceBySchemaInternal(
    value,
    undefined,
    new Set<object>(),
    rootSchema
  );
}

function coerceStringWithoutSchema(value: string): unknown {
  const s = value.trim();
  const lower = s.toLowerCase();
  if (lower === "true") {
    return true;
  }
  if (lower === "false") {
    return false;
  }
  if (NUMERIC_REGEX.test(s)) {
    const num = Number(s);
    if (Number.isFinite(num)) {
      return num;
    }
  }

  if (
    (s.startsWith("{") && s.endsWith("}")) ||
    (s.startsWith("[") && s.endsWith("]"))
  ) {
    try {
      const parsed = JSON.parse(s);
      return coerceBySchema(parsed, undefined);
    } catch {
      // Fall through to original string
    }
  }
  return value;
}

function coerceObjectToObject(
  value: Record<string, unknown>,
  unwrapped: Record<string, unknown>,
  rootSchema: unknown
): Record<string, unknown> {
  const normalizedInput = applyStrictRequiredKeyRename(value, unwrapped);
  const out = Object.create(null) as Record<string, unknown>;
  for (const [k, v] of Object.entries(normalizedInput)) {
    out[k] = coerceValueForKey(v, k, unwrapped, rootSchema);
  }
  return out;
}

function canCoerceEmptyStringToObject(
  unwrapped: Record<string, unknown>
): boolean {
  if (Array.isArray(unwrapped.required) && unwrapped.required.length > 0) {
    return false;
  }
  if (
    typeof unwrapped.minProperties === "number" &&
    unwrapped.minProperties > 0
  ) {
    return false;
  }
  return true;
}

function coerceStringToObject(
  s: string,
  unwrapped: Record<string, unknown>,
  rootSchema: unknown
): unknown {
  if (s === "" && canCoerceEmptyStringToObject(unwrapped)) {
    return {};
  }

  const parsed = parseLooseStructuredString(s);
  if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
    return coerceObjectToObject(
      parsed as Record<string, unknown>,
      unwrapped,
      rootSchema
    );
  }

  const xmlChildren = parseXmlChildrenValue(s);
  if (xmlChildren) {
    return coerceObjectToObject(xmlChildren, unwrapped, rootSchema);
  }

  return null;
}

function coerceObjectToPrimitive(
  value: Record<string, unknown>,
  schemaType: string | undefined,
  fullSchema?: Record<string, unknown>
): unknown {
  if (!isPrimitiveSchemaType(schemaType)) {
    return null;
  }

  const keys = Object.keys(value);
  if (keys.length !== 1) {
    return null;
  }

  const singleValue = value[keys[0]];
  if (singleValue && typeof singleValue === "object") {
    return null;
  }

  const coerced = coerceBySchema(
    singleValue,
    fullSchema ?? { type: schemaType }
  );
  return isPrimitiveMatchForSchemaType(coerced, schemaType) ? coerced : null;
}

function coerceStringValue(
  value: string,
  schemaType: string | undefined,
  u: Record<string, unknown>,
  rootSchema: unknown
): unknown {
  const s = value.trim();

  if (schemaType === "object") {
    const result = coerceStringToObject(s, u, rootSchema);
    if (result !== null) {
      return result;
    }
  }

  if (schemaType === "array") {
    const result = coerceStringToArray(s, u, (itemValue, itemSchema) =>
      coerceBySchemaInternal(
        itemValue,
        itemSchema,
        new Set<object>(),
        rootSchema
      )
    );
    if (result !== null) {
      return result;
    }
  }

  const primitiveResult = coerceStringToPrimitive(s, schemaType);
  if (primitiveResult !== null) {
    return primitiveResult;
  }

  const enumWhitespaceCanonical = coerceStringByEnumWhitespace(s, u);
  if (enumWhitespaceCanonical !== null) {
    return enumWhitespaceCanonical;
  }

  return value;
}

function coerceByStrictAllOfObjectSchemas(
  value: unknown,
  allOf: unknown,
  rootSchema: unknown
): unknown {
  if (!Array.isArray(allOf)) {
    return value;
  }
  let output = value;
  for (const subSchema of allOf) {
    const unwrapped = resolveSchemaRef(unwrapJsonSchema(subSchema), rootSchema);
    if (
      unwrapped &&
      typeof unwrapped === "object" &&
      !Array.isArray(unwrapped) &&
      getStrictObjectSchemaInfo(unwrapped as Record<string, unknown>)
    ) {
      output = coerceBySchemaInternal(
        output,
        subSchema,
        new Set<object>(),
        rootSchema
      );
    }
  }
  return output;
}

/**
 * Text that means `null` for a schema that allows null: a literal `null`
 * (models write it for nullable fields in every text protocol), or an empty
 * value when the schema has no string branch to hold it.
 */
function isNullText(value: string, valueSchema: unknown): boolean {
  const trimmed = value.trim();
  return (
    trimmed === "null" ||
    (trimmed === "" && !schemaAllowsStringType(valueSchema))
  );
}

const NOT_NULLABLE = Symbol("not-nullable");

function resolveAcyclicNullableBranch(u: Record<string, unknown>): unknown {
  const seen = new Set<object>([u]);
  let current: unknown = nullableBranch(u);
  while (current !== undefined) {
    const unwrapped = unwrapJsonSchema(current);
    if (
      !unwrapped ||
      typeof unwrapped !== "object" ||
      Array.isArray(unwrapped)
    ) {
      return current;
    }
    if (seen.has(unwrapped)) {
      return undefined;
    }
    seen.add(unwrapped);
    const next = schemaAllowsNull(unwrapped)
      ? nullableBranch(unwrapped as Record<string, unknown>)
      : undefined;
    if (next === undefined) {
      return unwrapped;
    }
    current = next;
  }
  return undefined;
}

/** Null handling for a schema that allows null, or NOT_NULLABLE to go on. */
function coerceNullable(
  value: unknown,
  u: Record<string, unknown>,
  seen: Set<object>,
  rootSchema: unknown
): unknown | typeof NOT_NULLABLE {
  if (!schemaAllowsNull(u)) {
    return NOT_NULLABLE;
  }
  const branch = resolveAcyclicNullableBranch(u);
  if (value === null) {
    return null;
  }
  if (typeof value === "string" && isNullText(value, branch ?? u)) {
    return null;
  }
  if (branch === undefined || branch === u) {
    return NOT_NULLABLE;
  }
  const nextSeen = new Set(seen);
  nextSeen.add(u);
  return coerceBySchemaInternal(value, branch, nextSeen, rootSchema);
}

export function coerceBySchema(value: unknown, schema?: unknown): unknown {
  const rootSchema = unwrapJsonSchema(schema);
  return coerceBySchemaInternal(value, schema, new Set<object>(), rootSchema);
}

function coerceUntypedOrUnion(
  value: unknown,
  u: Record<string, unknown>,
  unwrapped: object,
  seen: Set<object>,
  rootSchema: unknown
): { handled: boolean; value: unknown } {
  if (!(Array.isArray(u.anyOf) || Array.isArray(u.oneOf))) {
    return { handled: false, value };
  }
  const nextSeen = new Set(seen);
  nextSeen.add(unwrapped);
  return {
    handled: true,
    value: coerceByUnionSchemas(
      value,
      u,
      (val, branch, branchSeen) =>
        coerceBySchemaInternal(val, branch, branchSeen, rootSchema),
      nextSeen
    ),
  };
}

function coercePlainObjectValue(
  value: unknown,
  schemaType: string | undefined,
  u: Record<string, unknown>,
  rootSchema: unknown
): { handled: boolean; value: unknown } {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return { handled: false, value };
  }
  const record = value as Record<string, unknown>;
  if (schemaType === "object") {
    return {
      handled: true,
      value: coerceObjectToObject(record, u, rootSchema),
    };
  }
  if (isPrimitiveSchemaType(schemaType)) {
    const primitiveResult = coerceObjectToPrimitive(record, schemaType, u);
    if (primitiveResult !== null) {
      return { handled: true, value: primitiveResult };
    }
  }
  return { handled: false, value };
}

function coerceBySchemaInternal(
  value: unknown,
  schema: unknown,
  seen: Set<object>,
  rootSchema: unknown
): unknown {
  const unwrapped = resolveSchemaRef(unwrapJsonSchema(schema), rootSchema);
  if (!unwrapped || typeof unwrapped !== "object") {
    return typeof value === "string" ? coerceStringWithoutSchema(value) : value;
  }
  if (seen.has(unwrapped)) {
    return value;
  }

  const nullable = coerceNullable(
    value,
    unwrapped as Record<string, unknown>,
    seen,
    rootSchema
  );
  if (nullable !== NOT_NULLABLE) {
    return nullable;
  }

  const schemaType = getSchemaType(unwrapped);
  const u = unwrapped as Record<string, unknown>;
  const valueAfterAllOf = coerceByStrictAllOfObjectSchemas(
    value,
    u.allOf,
    rootSchema
  );
  if (
    valueAfterAllOf === null &&
    Array.isArray(u.type) &&
    u.type.includes("null")
  ) {
    return valueAfterAllOf;
  }

  if (schemaType === undefined) {
    const unionResult = coerceUntypedOrUnion(
      valueAfterAllOf,
      u,
      unwrapped,
      seen,
      rootSchema
    );
    if (unionResult.handled) {
      return unionResult.value;
    }
  }

  if (typeof valueAfterAllOf === "string") {
    return coerceStringValue(valueAfterAllOf, schemaType, u, rootSchema);
  }

  const primitiveString = coercePrimitiveToString(valueAfterAllOf, schemaType);
  if (primitiveString !== null) {
    return primitiveString;
  }

  const objectResult = coercePlainObjectValue(
    valueAfterAllOf,
    schemaType,
    u,
    rootSchema
  );
  if (objectResult.handled) {
    return objectResult.value;
  }

  if (schemaType === "array") {
    const prefixItems = Array.isArray(u.prefixItems)
      ? (u.prefixItems as unknown[])
      : undefined;
    const itemsSchema = u.items as unknown;

    return coerceArrayValue(
      valueAfterAllOf,
      prefixItems,
      itemsSchema,
      (itemValue, itemSchema) =>
        coerceBySchemaInternal(
          itemValue,
          itemSchema,
          new Set<object>(),
          rootSchema
        )
    );
  }

  return valueAfterAllOf;
}
