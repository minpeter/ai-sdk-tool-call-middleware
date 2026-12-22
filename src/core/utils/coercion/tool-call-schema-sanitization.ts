import { resolveSchemaRef, unwrapJsonSchema } from "../../../schema-coerce";
import { getArrayItemSchema } from "./tool-call-array-schema";
import {
  getToolInputPropertyNames,
  getToolInputPropertySchema,
} from "./tool-call-object-schema";

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function sanitizeToolCallArrayBySchema(
  values: readonly unknown[],
  schema: unknown,
  seen: WeakSet<object>,
  rootSchema: unknown
): unknown[] {
  const resolvedSchema = resolveSchemaRef(unwrapJsonSchema(schema), rootSchema);
  return values.flatMap((value, index) => {
    const itemSchema = getArrayItemSchema(resolvedSchema, index);
    if (itemSchema === false) {
      return [];
    }
    if (itemSchema === undefined) {
      return [value];
    }
    return [sanitizeToolCallValueBySchema(value, itemSchema, seen, rootSchema)];
  });
}

function sanitizeToolCallObjectBySchema(
  value: Record<string, unknown>,
  schema: unknown,
  propertyNames: Set<string>,
  seen: WeakSet<object>,
  rootSchema: unknown
): Record<string, unknown> {
  const sanitized = Object.create(null) as Record<string, unknown>;
  for (const [key, nestedValue] of Object.entries(value)) {
    if (propertyNames.has(key)) {
      const propertySchema = getToolInputPropertySchema(
        schema,
        key,
        value,
        rootSchema
      );
      if (propertySchema === false) {
        continue;
      }
      sanitized[key] = sanitizeToolCallValueBySchema(
        nestedValue,
        propertySchema,
        seen,
        rootSchema
      );
    }
  }
  return sanitized;
}

function sanitizeToolCallValueBySchema(
  value: unknown,
  schema: unknown,
  seen: WeakSet<object>,
  rootSchema: unknown
): unknown {
  if (Array.isArray(value)) {
    if (seen.has(value)) {
      return value;
    }
    seen.add(value);
    return sanitizeToolCallArrayBySchema(value, schema, seen, rootSchema);
  }

  const propertyNames = getToolInputPropertyNames(schema, value, rootSchema);
  if (!(propertyNames && isRecord(value))) {
    return value;
  }
  if (seen.has(value)) {
    return value;
  }
  seen.add(value);
  return sanitizeToolCallObjectBySchema(
    value,
    schema,
    propertyNames,
    seen,
    rootSchema
  );
}

export function sanitizeToolCallArgsBySchema(
  args: unknown,
  schema: unknown
): unknown {
  return sanitizeToolCallValueBySchema(
    args,
    schema,
    new WeakSet(),
    unwrapJsonSchema(schema)
  );
}
