import { getSchemaType, unwrapJsonSchema } from "./schema-introspection";

function asRecord(schema: unknown): Record<string, unknown> | undefined {
  const s = unwrapJsonSchema(schema);
  return s && typeof s === "object" && !Array.isArray(s)
    ? (s as Record<string, unknown>)
    : undefined;
}

/** A schema that only admits null: `type: "null"`, `const: null`, `enum: [null]`. */
export function isNullOnlySchema(schema: unknown): boolean {
  const s = asRecord(schema);
  if (!s) {
    return false;
  }
  if (Array.isArray(s.type)) {
    return s.type.length === 1 && s.type[0] === "null";
  }
  if (s.type === "null") {
    return true;
  }
  if ("const" in s) {
    return s.const === null;
  }
  return (
    Array.isArray(s.enum) &&
    s.enum.length > 0 &&
    s.enum.every((v) => v === null)
  );
}

function enumOrConstAllowsNull(s: Record<string, unknown>): boolean {
  if ("const" in s) {
    return s.const === null;
  }
  return Array.isArray(s.enum) && s.enum.includes(null);
}

function typeAllowsNull(s: Record<string, unknown>): boolean {
  return (
    s.nullable === true ||
    s.type === "null" ||
    (Array.isArray(s.type) && s.type.includes("null"))
  );
}

/** Whether a value of null satisfies the schema (combinators included). */
export function schemaAllowsNull(
  schema: unknown,
  seen = new Set<object>()
): boolean {
  const unwrapped = unwrapJsonSchema(schema);
  if (unwrapped === true) {
    return true;
  }
  const s = asRecord(unwrapped);
  if (!s || seen.has(s)) {
    return false;
  }
  seen.add(s);
  if (typeAllowsNull(s) || enumOrConstAllowsNull(s)) {
    return true;
  }
  const allOf = Array.isArray(s.allOf) ? s.allOf : undefined;
  if (allOf?.length && allOf.every((b) => schemaAllowsNull(b, new Set(seen)))) {
    return true;
  }
  return [s.anyOf, s.oneOf].some(
    (branches) =>
      Array.isArray(branches) &&
      branches.some((b) => schemaAllowsNull(b, new Set(seen)))
  );
}

/** The only non-null branch of `anyOf`/`oneOf` (zod `.nullable()`), if any. */
export function nullableBranch(s: Record<string, unknown>): unknown {
  for (const branches of [s.anyOf, s.oneOf]) {
    if (!(Array.isArray(branches) && branches.some(isNullOnlySchema))) {
      continue;
    }
    const others = branches.filter((branch) => !isNullOnlySchema(branch));
    if (others.length === 1) {
      return others[0];
    }
  }
}

/** Whether some string value can satisfy the schema. */
export function schemaAllowsStringType(schema: unknown): boolean {
  const s = asRecord(schema);
  if (!s) {
    return true;
  }
  if ("const" in s) {
    return typeof s.const === "string";
  }
  if (Array.isArray(s.enum)) {
    return s.enum.some((v) => typeof v === "string");
  }
  const branches = [s.anyOf, s.oneOf].find(Array.isArray);
  if (branches) {
    return branches.some(schemaAllowsStringType);
  }
  const t = s.type;
  if (t === undefined) {
    return getSchemaType(s) === undefined;
  }
  return t === "string" || (Array.isArray(t) && t.includes("string"));
}
