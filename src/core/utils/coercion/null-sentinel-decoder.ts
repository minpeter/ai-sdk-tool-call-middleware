import {
  compileSafePatternPropertyRegex,
  resolveLocalJsonPointer,
} from "../../../schema-coerce";
import { validateToolCallArguments } from "./tool-call-validator";
import {
  getPrefixItems,
  isPlainRecord,
} from "./tool-call-validator-primitives";

const DEFAULT_MAX_DEPTH = 64;

function decodeUnionBranchBySchema(
  value: unknown,
  branches: readonly unknown[],
  rootSchema: unknown,
  sentinelKeysBySchema: WeakMap<Record<string, unknown>, Set<string>>,
  depth: number
): unknown {
  for (const branch of branches) {
    if (!isPlainRecord(branch)) {
      continue;
    }
    const candidate = decodeNullSentinelsBySchemaInternal(
      value,
      branch,
      rootSchema,
      sentinelKeysBySchema,
      depth + 1,
      new Set()
    );
    const probe = validateToolCallArguments(candidate, branch);
    if (probe.valid) {
      return candidate;
    }
  }
  return value;
}

function decodeArrayBySchema(
  current: unknown[],
  schema: Record<string, unknown>,
  rootSchema: unknown,
  sentinelKeysBySchema: WeakMap<Record<string, unknown>, Set<string>>,
  depth: number
): unknown[] {
  const prefixItems = getPrefixItems(schema);
  const itemsSchema =
    schema.items !== undefined && !Array.isArray(schema.items)
      ? schema.items
      : undefined;
  let changed = false;
  const mapped = current.map((item, idx) => {
    const elemSchema =
      prefixItems && idx < prefixItems.length ? prefixItems[idx] : itemsSchema;
    const decodedItem = decodeNullSentinelsBySchemaInternal(
      item,
      elemSchema,
      rootSchema,
      sentinelKeysBySchema,
      depth + 1,
      new Set()
    );
    if (decodedItem !== item) {
      changed = true;
    }
    return decodedItem;
  });
  return changed ? mapped : current;
}

function decodeObjectEntryBySchema(
  key: string,
  entry: unknown,
  properties: Record<string, unknown> | undefined,
  patternProperties: Record<string, unknown> | undefined,
  additionalProperties: Record<string, unknown> | undefined,
  rootSchema: unknown,
  sentinelKeysBySchema: WeakMap<Record<string, unknown>, Set<string>>,
  depth: number
): unknown {
  let decodedEntry = entry;
  let matchedProp = false;
  if (properties && Object.hasOwn(properties, key)) {
    matchedProp = true;
    decodedEntry = decodeNullSentinelsBySchemaInternal(
      decodedEntry,
      properties[key],
      rootSchema,
      sentinelKeysBySchema,
      depth + 1,
      new Set()
    );
  }
  if (patternProperties) {
    for (const [pattern, subSchema] of Object.entries(patternProperties)) {
      const regex = compileSafePatternPropertyRegex(pattern);
      if (regex?.test(key)) {
        matchedProp = true;
        decodedEntry = decodeNullSentinelsBySchemaInternal(
          decodedEntry,
          subSchema,
          rootSchema,
          sentinelKeysBySchema,
          depth + 1,
          new Set()
        );
      }
    }
  }
  if (!matchedProp && additionalProperties) {
    decodedEntry = decodeNullSentinelsBySchemaInternal(
      decodedEntry,
      additionalProperties,
      rootSchema,
      sentinelKeysBySchema,
      depth + 1,
      new Set()
    );
  }
  return decodedEntry;
}

function decodeObjectBySchema(
  current: Record<string, unknown>,
  schema: Record<string, unknown>,
  rootSchema: unknown,
  sentinelKeysBySchema: WeakMap<Record<string, unknown>, Set<string>>,
  depth: number
): Record<string, unknown> {
  const sentinelKeys = sentinelKeysBySchema.get(schema);
  const properties = isPlainRecord(schema.properties)
    ? schema.properties
    : undefined;
  const patternProperties = isPlainRecord(schema.patternProperties)
    ? schema.patternProperties
    : undefined;
  const additionalProperties = isPlainRecord(schema.additionalProperties)
    ? schema.additionalProperties
    : undefined;

  let changed = false;
  const out: Record<string, unknown> = {};
  for (const [key, entry] of Object.entries(current)) {
    if (entry === null && sentinelKeys?.has(key)) {
      changed = true;
      continue;
    }
    const decodedEntry = decodeObjectEntryBySchema(
      key,
      entry,
      properties,
      patternProperties,
      additionalProperties,
      rootSchema,
      sentinelKeysBySchema,
      depth
    );
    if (decodedEntry !== entry) {
      changed = true;
    }
    out[key] = decodedEntry;
  }
  return changed ? out : current;
}

function decodeCombinatorsBySchema(
  value: unknown,
  schema: Record<string, unknown>,
  rootSchema: unknown,
  sentinelKeysBySchema: WeakMap<Record<string, unknown>, Set<string>>,
  depth: number,
  visitedRefs: ReadonlySet<string>
): unknown {
  let current = value;

  if (typeof schema.$ref === "string" && !visitedRefs.has(schema.$ref)) {
    const target = resolveLocalJsonPointer(rootSchema, schema.$ref);
    if (isPlainRecord(target)) {
      const nextVisited = new Set(visitedRefs);
      nextVisited.add(schema.$ref);
      current = decodeNullSentinelsBySchemaInternal(
        current,
        target,
        rootSchema,
        sentinelKeysBySchema,
        depth + 1,
        nextVisited
      );
    }
  }

  if (Array.isArray(schema.allOf)) {
    for (const branch of schema.allOf) {
      current = decodeNullSentinelsBySchemaInternal(
        current,
        branch,
        rootSchema,
        sentinelKeysBySchema,
        depth + 1,
        new Set()
      );
    }
  }

  if (Array.isArray(schema.anyOf)) {
    current = decodeUnionBranchBySchema(
      current,
      schema.anyOf,
      rootSchema,
      sentinelKeysBySchema,
      depth
    );
  }

  if (Array.isArray(schema.oneOf)) {
    current = decodeUnionBranchBySchema(
      current,
      schema.oneOf,
      rootSchema,
      sentinelKeysBySchema,
      depth
    );
  }

  return current;
}

function decodeNullSentinelsBySchemaInternal(
  value: unknown,
  schema: unknown,
  rootSchema: unknown,
  sentinelKeysBySchema: WeakMap<Record<string, unknown>, Set<string>>,
  depth: number,
  visitedRefs: ReadonlySet<string>
): unknown {
  if (
    depth > DEFAULT_MAX_DEPTH ||
    value === null ||
    typeof value !== "object" ||
    !isPlainRecord(schema)
  ) {
    return value;
  }

  const current = decodeCombinatorsBySchema(
    value,
    schema,
    rootSchema,
    sentinelKeysBySchema,
    depth,
    visitedRefs
  );

  if (Array.isArray(current)) {
    return decodeArrayBySchema(
      current,
      schema,
      rootSchema,
      sentinelKeysBySchema,
      depth
    );
  }

  if (!isPlainRecord(current)) {
    return current;
  }

  return decodeObjectBySchema(
    current,
    schema,
    rootSchema,
    sentinelKeysBySchema,
    depth
  );
}

/**
 * Schema-guided reversible null-sentinel decoder supporting `$defs`/`$ref`,
 * unions (`anyOf`/`oneOf`/`allOf`), `prefixItems`, and property names
 * containing dots. Never mutates `args`.
 *
 * @internal
 */
export function decodeNullSentinelsBySchema<T>(
  args: T,
  rootSchema: unknown,
  sentinelKeysBySchema: WeakMap<Record<string, unknown>, Set<string>>
): T {
  return decodeNullSentinelsBySchemaInternal(
    args,
    rootSchema,
    rootSchema,
    sentinelKeysBySchema,
    0,
    new Set()
  ) as T;
}
