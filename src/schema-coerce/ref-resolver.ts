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

/**
 * Dereferences a schema's local `$ref` (and chained local `$ref`s) against
 * `rootSchema`, merging any Draft 2020-12 sibling keywords (such as
 * `description`, `default`, or extra constraints) without mutating source
 * objects.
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

    const merged: Record<string, unknown> = { ...target };
    for (const key of siblingKeys) {
      merged[key] = current[key];
    }
    current = merged;
  }

  return current;
}
