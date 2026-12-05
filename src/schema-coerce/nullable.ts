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

function typeAllowsNull(type: unknown): boolean {
  return type === "null" || (Array.isArray(type) && type.includes("null"));
}

function branchesAllowNull(
  branches: unknown,
  seen: Set<object>,
  every: boolean
): boolean | undefined {
  if (!Array.isArray(branches)) {
    return;
  }
  // Inside a combinator, a branch with no constraints admits anything.
  const allows = (branch: unknown) =>
    schemaAllowsNull(branch, new Set(seen), true);
  return every
    ? branches.length > 0 && branches.every(allows)
    : branches.some(allows);
}

/**
 * Whether null satisfies the schema. Every keyword present must allow it
 * (JSON Schema keywords are conjunctive): `type`, `const`/`enum`, `allOf`
 * (each branch), `anyOf`/`oneOf` (some branch), `not` (its schema must
 * not). OpenAPI `nullable: true` admits null on its own. A schema with none
 * of these constraints, or one only inferable as an object/array, does not
 * count as nullable.
 */
export function schemaAllowsNull(
  schema: unknown,
  seen = new Set<object>(),
  unconstrainedAllows = false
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
  if (s.nullable === true) {
    return true;
  }
  const checks: (boolean | undefined)[] = [
    "type" in s ? typeAllowsNull(s.type) : undefined,
    "const" in s ? s.const === null : undefined,
    Array.isArray(s.enum) ? s.enum.includes(null) : undefined,
    branchesAllowNull(s.allOf, seen, true),
    branchesAllowNull(s.anyOf, seen, false),
    branchesAllowNull(s.oneOf, seen, false),
    // `not: X` admits null exactly when X does not.
    "not" in s ? !schemaAllowsNull(s.not, new Set(seen), true) : undefined,
  ];
  const present = checks.filter((check) => check !== undefined);
  if (present.length === 0) {
    return unconstrainedAllows && getSchemaType(s) === undefined;
  }
  return present.every(Boolean);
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
export function schemaAllowsStringType(
  schema: unknown,
  seen = new Set<object>()
): boolean {
  const s = asRecord(schema);
  if (!s) {
    return true;
  }
  if (seen.has(s)) {
    return false;
  }
  seen.add(s);
  if ("const" in s) {
    return typeof s.const === "string";
  }
  if (Array.isArray(s.enum)) {
    return s.enum.some((v) => typeof v === "string");
  }
  const t = s.type;
  if (t !== undefined) {
    const typeAllowsString =
      t === "string" || (Array.isArray(t) && t.includes("string"));
    if (!typeAllowsString) {
      return false;
    }
  }
  if (
    Array.isArray(s.allOf) &&
    s.allOf.length > 0 &&
    !s.allOf.every((branch) => schemaAllowsStringType(branch, new Set(seen)))
  ) {
    return false;
  }
  for (const key of ["anyOf", "oneOf"] as const) {
    const branches = s[key];
    if (
      Array.isArray(branches) &&
      branches.length > 0 &&
      !branches.some((branch) => schemaAllowsStringType(branch, new Set(seen)))
    ) {
      return false;
    }
  }
  if (t !== undefined) {
    return true;
  }
  return getSchemaType(s) === undefined;
}
