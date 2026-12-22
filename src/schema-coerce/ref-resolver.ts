import { isPrototypeSensitiveKey } from "../shared/prototype-keys";

const MAX_REF_RESOLUTION_HOPS = 16;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function unescapeJsonPointerToken(token: string): string {
  return token.replace(/~1/g, "/").replace(/~0/g, "~");
}

/**
 * Returns true if `$ref` points outside the current document (e.g. `http://`,
 * `https://`, `file://`, or any relative/external URI not starting with `#`).
 */
export function isExternalSchemaRef(ref: string): boolean {
  return !(ref === "#" || ref.startsWith("#/"));
}

/**
 * Resolves a local JSON Pointer `#/...` against `rootSchema`.
 *
 * Fails closed (returns `undefined`) for:
 * - external URIs (`http://`, `https://`, `file://`, etc.) — never performs
 *   network or filesystem I/O
 * - prototype-sensitive pointer segments (`__proto__`, `constructor`, `prototype`)
 * - missing targets or non-object roots
 */
export function resolveLocalJsonPointer(
  rootSchema: unknown,
  ref: string
): unknown {
  if (ref === "#") {
    return rootSchema;
  }
  if (!ref.startsWith("#/")) {
    return undefined;
  }

  let current: unknown = rootSchema;
  const rawSegments = ref.slice(2).split("/");
  for (const rawSegment of rawSegments) {
    const segment = unescapeJsonPointerToken(rawSegment);
    if (isPrototypeSensitiveKey(segment)) {
      return undefined;
    }
    if (Array.isArray(current)) {
      const index = Number(segment);
      if (!Number.isInteger(index) || index < 0 || index >= current.length) {
        return undefined;
      }
      current = current[index];
      continue;
    }
    if (!(isRecord(current) && Object.hasOwn(current, segment))) {
      return undefined;
    }
    current = current[segment];
  }

  return current;
}

const ANNOTATION_KEYWORDS = new Set([
  "$comment",
  "default",
  "deprecated",
  "description",
  "examples",
  "readOnly",
  "title",
  "writeOnly",
]);

function mergePropertyMaps(
  baseProperties: Record<string, unknown>,
  siblingProperties: Record<string, unknown>
): Record<string, unknown> {
  const combinedProps: Record<string, unknown> = { ...baseProperties };
  for (const [propName, propSchema] of Object.entries(siblingProperties)) {
    combinedProps[propName] = Object.hasOwn(combinedProps, propName)
      ? { allOf: [combinedProps[propName], propSchema] }
      : propSchema;
  }
  return combinedProps;
}

function mergeRefWithSiblings(
  target: Record<string, unknown>,
  referring: Record<string, unknown>,
  siblingKeys: readonly string[]
): Record<string, unknown> {
  const merged: Record<string, unknown> = { ...target };
  const extraAllOf: Record<string, unknown>[] = [];

  for (const key of siblingKeys) {
    const siblingVal = referring[key];
    if (!Object.hasOwn(merged, key) || ANNOTATION_KEYWORDS.has(key)) {
      merged[key] = siblingVal;
    } else if (
      key === "required" &&
      Array.isArray(merged.required) &&
      Array.isArray(siblingVal)
    ) {
      merged.required = Array.from(
        new Set([...merged.required, ...siblingVal])
      );
    } else if (
      key === "properties" &&
      isRecord(merged.properties) &&
      isRecord(siblingVal)
    ) {
      merged.properties = mergePropertyMaps(merged.properties, siblingVal);
    } else if (
      key === "allOf" &&
      Array.isArray(merged.allOf) &&
      Array.isArray(siblingVal)
    ) {
      merged.allOf = [...merged.allOf, ...siblingVal];
    } else {
      extraAllOf.push({ [key]: siblingVal });
    }
  }

  if (extraAllOf.length > 0) {
    merged.allOf = [
      ...(Array.isArray(merged.allOf) ? merged.allOf : []),
      ...extraAllOf,
    ];
  }
  return merged;
}

/**
 * Dereferences a schema's local `$ref` (and chained local `$ref`s) against
 * `rootSchema`, preserving both the referenced target and Draft 2020-12
 * sibling keywords (merging `required`/`properties` and preserving conflicting
 * validation constraints via `allOf`) without mutating source objects.
 *
 * Returns `schema` unchanged when it has no `$ref`, or returns `undefined` if
 * `$ref` is external, cyclic, or unresolvable so callers can fail closed.
 */
export function resolveSchemaRef(
  schema: unknown,
  rootSchema: unknown
): unknown {
  if (!(isRecord(schema) && typeof schema.$ref === "string")) {
    return schema;
  }
  if (!rootSchema) {
    return undefined;
  }

  let current: unknown = schema;
  const visitedRefs = new Set<string>();
  let hops = 0;

  while (isRecord(current) && typeof current.$ref === "string") {
    const ref = current.$ref;
    if (isExternalSchemaRef(ref) || visitedRefs.has(ref)) {
      return undefined;
    }
    hops += 1;
    if (hops > MAX_REF_RESOLUTION_HOPS) {
      return undefined;
    }
    visitedRefs.add(ref);

    const target = resolveLocalJsonPointer(rootSchema, ref);
    if (target === undefined) {
      return undefined;
    }

    const siblingKeys = Object.keys(current).filter((key) => key !== "$ref");
    if (siblingKeys.length === 0 || !isRecord(target)) {
      current = target;
      continue;
    }

    current = mergeRefWithSiblings(target, current, siblingKeys);
  }

  return current;
}
