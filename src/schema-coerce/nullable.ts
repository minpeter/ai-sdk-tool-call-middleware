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

const SCHEMA_ANNOTATION_KEYS = new Set([
  "description",
  "title",
  "$comment",
  "default",
  "examples",
]);

function notSchemaForbidsAllStrings(
  notSchema: unknown,
  seen: Set<object>
): boolean {
  const unwrapped = unwrapJsonSchema(notSchema);
  if (unwrapped === true) {
    return true;
  }
  const s = asRecord(unwrapped);
  if (!s || seen.has(s)) {
    return false;
  }
  seen.add(s);
  const constraintKeys = Object.keys(s).filter(
    (k) => !SCHEMA_ANNOTATION_KEYS.has(k)
  );
  if (constraintKeys.length === 0) {
    return true;
  }
  if (
    constraintKeys.length === 1 &&
    constraintKeys[0] === "type" &&
    (s.type === "string" ||
      (Array.isArray(s.type) && s.type.includes("string")))
  ) {
    return true;
  }
  if (
    constraintKeys.length === 1 &&
    constraintKeys[0] === "anyOf" &&
    Array.isArray(s.anyOf)
  ) {
    return s.anyOf.some((branch) =>
      notSchemaForbidsAllStrings(branch, new Set(seen))
    );
  }
  return false;
}

function combinatorsAllowStringType(
  s: Record<string, unknown>,
  seen: Set<object>
): boolean {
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
  return true;
}

/** Whether some string value can satisfy the schema. */
export function schemaAllowsStringType(
  schema: unknown,
  seen = new Set<object>()
): boolean {
  const unwrapped = unwrapJsonSchema(schema);
  if (unwrapped === false) {
    return false;
  }
  const s = asRecord(unwrapped);
  if (!s) {
    return true;
  }
  if (seen.has(s)) {
    return false;
  }
  seen.add(s);
  if ("const" in s && typeof s.const !== "string") {
    return false;
  }
  if (Array.isArray(s.enum) && !s.enum.some((v) => typeof v === "string")) {
    return false;
  }
  if ("not" in s && notSchemaForbidsAllStrings(s.not, new Set(seen))) {
    return false;
  }
  const t = s.type;
  if (t !== undefined) {
    const typeAllowsString =
      t === "string" || (Array.isArray(t) && t.includes("string"));
    if (!typeAllowsString) {
      return false;
    }
  }
  if (!combinatorsAllowStringType(s, seen)) {
    return false;
  }
  if ("const" in s || Array.isArray(s.enum) || t !== undefined) {
    return true;
  }
  return getSchemaType(s) === undefined;
}

function typeIsStringOrNullOnly(type: unknown): boolean {
  return (
    type === "string" ||
    (Array.isArray(type) &&
      type.includes("string") &&
      type.every((t) => t === "string" || t === "null"))
  );
}

function branchesAreStringOrNullOnly(
  branches: unknown,
  seen: Set<object>
): boolean {
  return (
    Array.isArray(branches) &&
    branches.length > 0 &&
    branches.every(
      (b) =>
        unwrapJsonSchema(b) === false ||
        isNullOnlySchema(b) ||
        isStringOrNullableStringSchema(b, new Set(seen))
    )
  );
}

/**
 * Whether the schema accepts only `string` (or `string | null`) values — never
 * numbers, booleans, objects, or arrays — including when expressed via
 * `type: ["string", "null"]`, OpenAPI `nullable: true`, `anyOf`/`oneOf`, or
 * conjunctive `allOf` branches.
 */
export function isStringOrNullableStringSchema(
  schema: unknown,
  seen = new Set<object>()
): boolean {
  const s = asRecord(schema);
  if (!s || seen.has(s)) {
    return false;
  }
  if (!schemaAllowsStringType(s, new Set(seen))) {
    return false;
  }
  seen.add(s);

  const narrowedByType = "type" in s && typeIsStringOrNullOnly(s.type);
  const narrowedByConst = "const" in s && typeof s.const === "string";
  const narrowedByEnum =
    Array.isArray(s.enum) &&
    s.enum.length > 0 &&
    s.enum.every((v) => typeof v === "string" || v === null) &&
    s.enum.some((v) => typeof v === "string");
  const narrowedByUnion =
    branchesAreStringOrNullOnly(s.anyOf, seen) ||
    branchesAreStringOrNullOnly(s.oneOf, seen);
  const narrowedByAllOf =
    Array.isArray(s.allOf) &&
    s.allOf.some((b) => isStringOrNullableStringSchema(b, new Set(seen)));

  return (
    narrowedByType ||
    narrowedByConst ||
    narrowedByEnum ||
    narrowedByUnion ||
    narrowedByAllOf
  );
}
