/**
 * XML entity decoding for Qwen3Coder-family parameter values.
 *
 * Values are raw text, as the model wrote them, with one exception: a
 * string value the model evidently XML-escaped as a whole (`i &lt;= 10`) is
 * decoded (see decodeIfFullyXmlEscaped). Text the schema coercion reads as
 * JSON (array and object parameters) always stays raw: decoding `\"&quot;\"`
 * inside a JSON string breaks the JSON.
 */
import type { LanguageModelV4FunctionTool } from "@ai-sdk/provider";
import { getSchemaType, unwrapJsonSchema } from "../../../schema-coerce";
import {
  nullableBranch,
  schemaAllowsNull,
} from "../../../schema-coerce/nullable";
import { getPatternSchemasForKey } from "../../../schema-coerce/safe-pattern-regex";
import type { StrictObjectSchemaInfo } from "../../../schema-coerce/strict-object-key-rename";
import {
  getStrictObjectSchemaInfo,
  isStrictRequiredKeyRenameCandidate,
} from "../../../schema-coerce/strict-object-key-rename";
import {
  decodeIfFullyXmlEscaped,
  stableFullyXmlEscapedPrefix,
} from "../../../shared/xml-escape";

/**
 * How the schema coercion reads a parameter's text, which decides whether
 * it may be decoded:
 * - `json`: an array or object parameter; the text is parsed as JSON and
 *   stays raw.
 * - `string`: the text stays a string (or becomes a number, boolean or
 *   null); decoded when fully escaped.
 * - `untyped`: no schema covers the parameter; the coercion parses text
 *   that looks like a JSON array or object, so that stays raw, and any
 *   other text is decoded when fully escaped.
 */
export type Qwen3CoderParamValueKind = "json" | "string" | "untyped";

export type Qwen3CoderParamValueKindOf = (
  paramName: string
) => Qwen3CoderParamValueKind;

const MAX_SCHEMA_DEPTH = 16;
const SCHEMA_BRANCH_KEYS = ["anyOf", "oneOf", "allOf"] as const;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Whether the coercion may read a string under `schema` as JSON: an array
 * or object type, also as one branch of a union (`anyOf`, nullable types).
 */
function schemaReadsJsonText(schema: unknown, depth = 0): boolean {
  const type = getSchemaType(schema);
  if (type === "array" || type === "object") {
    return true;
  }
  const unwrapped = unwrapJsonSchema(schema);
  if (!isRecord(unwrapped) || depth >= MAX_SCHEMA_DEPTH) {
    return false;
  }
  return SCHEMA_BRANCH_KEYS.some((key) => {
    const branches = unwrapped[key];
    return (
      Array.isArray(branches) &&
      branches.some((branch) => schemaReadsJsonText(branch, depth + 1))
    );
  });
}

/**
 * Collects the root schema plus any `allOf` sub-schemas that
 * `coerceByStrictAllOfObjectSchemas` actually applies (i.e. strict object
 * schemas matching `getStrictObjectSchemaInfo`).
 */
function collectAppliedObjectSchemas(
  schema: Record<string, unknown>,
  seen = new Set<object>()
): Record<string, unknown>[] {
  if (seen.has(schema)) {
    return [];
  }
  seen.add(schema);
  const objects: Record<string, unknown>[] = [schema];
  if (Array.isArray(schema.allOf)) {
    for (const subSchema of schema.allOf) {
      const unwrapped = unwrapJsonSchema(subSchema);
      if (isRecord(unwrapped) && getStrictObjectSchemaInfo(unwrapped)) {
        objects.push(...collectAppliedObjectSchemas(unwrapped, seen));
      }
    }
  }
  return objects;
}

function isKeyDeclaredOnAnyObject(
  key: string,
  objects: readonly Record<string, unknown>[]
): boolean {
  return objects.some((obj) => {
    if (isRecord(obj.properties) && Object.hasOwn(obj.properties, key)) {
      return true;
    }
    const patternSchemas = getPatternSchemasForKey(obj.patternProperties, key);
    return patternSchemas.length > 0 && patternSchemas.some((s) => s !== false);
  });
}

/** Mirrors the coercion's per-key schema lookup (coerceValueForKey). */
function paramValueKind(
  schema: Record<string, unknown>,
  paramName: string
): Qwen3CoderParamValueKind {
  const declared: unknown[] = [];
  const additionalSchemas: Record<string, unknown>[] = [];
  let hasBooleanAdditional = false;
  for (const obj of collectAppliedObjectSchemas(schema)) {
    const { properties } = obj;
    if (isRecord(properties) && Object.hasOwn(properties, paramName)) {
      declared.push(properties[paramName]);
    }
    declared.push(...getPatternSchemasForKey(obj.patternProperties, paramName));
    if (isRecord(obj.additionalProperties)) {
      additionalSchemas.push(obj.additionalProperties);
    } else if (typeof obj.additionalProperties === "boolean") {
      hasBooleanAdditional = true;
    }
  }
  if (declared.length === 0) {
    if (additionalSchemas.length > 0) {
      declared.push(...additionalSchemas);
    } else if (hasBooleanAdditional) {
      return "string";
    } else {
      return "untyped";
    }
  }
  return declared.some((propertySchema) => schemaReadsJsonText(propertySchema))
    ? "json"
    : "string";
}

/** For a call whose tool (or its input schema) is unknown. */
export const untypedParamValueKind: Qwen3CoderParamValueKindOf = () =>
  "untyped";

/**
 * Whether a streaming partial parameter value can safely be emitted as a
 * JSON string prefix before the closing parameter tag arrives:
 * - `string`: plain string schema; coercion keeps any string as-is.
 * - `nullable-string`: string | null schema; safe once trimmed text cannot
 *   become `"null"`.
 * - `untyped`: no schema; safe once `stableQwen3CoderParamValuePrefix` ruled
 *   out structured JSON, boolean, and numeric prefixes.
 * - `defer`: non-string primitives (`boolean`, `number`, `integer`, `null`),
 *   `array`/`object`, `enum`/`const`, or unions that may change JSON type or
 *   canonicalize quotes/whitespace on completion.
 */
export type Qwen3CoderPartialProgressMode =
  | "defer"
  | "nullable-string"
  | "string"
  | "untyped";

export type Qwen3CoderPartialProgressModeOf = (
  paramName: string
) => Qwen3CoderPartialProgressMode;

function isPlainStringSchemaRecord(u: Record<string, unknown>): boolean {
  if (
    Object.hasOwn(u, "const") ||
    Array.isArray(u.enum) ||
    Array.isArray(u.allOf) ||
    Array.isArray(u.anyOf) ||
    Array.isArray(u.oneOf) ||
    "not" in u
  ) {
    return false;
  }
  const { type } = u;
  if (type === "string") {
    return true;
  }
  if (Array.isArray(type)) {
    return (
      type.every((entry) => entry === "string" || entry === "null") &&
      type.includes("string")
    );
  }
  if (type === undefined) {
    return getSchemaType(u) === undefined;
  }
  return false;
}

function propertyPartialProgressMode(
  propertySchema: unknown
): Qwen3CoderPartialProgressMode {
  const u = unwrapJsonSchema(propertySchema);
  if (typeof u === "boolean") {
    return "string";
  }
  if (!isRecord(u)) {
    return "untyped";
  }
  if (schemaAllowsNull(u)) {
    const branch = nullableBranch(u);
    if (branch !== undefined) {
      const unwrappedBranch = unwrapJsonSchema(branch);
      return isRecord(unwrappedBranch) &&
        isPlainStringSchemaRecord(unwrappedBranch)
        ? "nullable-string"
        : "defer";
    }
    return isPlainStringSchemaRecord(u) ? "nullable-string" : "defer";
  }
  return isPlainStringSchemaRecord(u) ? "string" : "defer";
}

function paramPartialProgressMode(
  schema: Record<string, unknown>,
  paramName: string
): Qwen3CoderPartialProgressMode {
  const objects = collectAppliedObjectSchemas(schema);
  const declared: unknown[] = [];
  const additionalSchemas: Record<string, unknown>[] = [];
  const strictInfos: StrictObjectSchemaInfo[] = [];
  let hasBooleanAdditional = false;
  for (const obj of objects) {
    const { properties } = obj;
    if (isRecord(properties) && Object.hasOwn(properties, paramName)) {
      declared.push(properties[paramName]);
    }
    declared.push(...getPatternSchemasForKey(obj.patternProperties, paramName));
    const strictInfo = getStrictObjectSchemaInfo(obj);
    if (strictInfo && strictInfo.required.length > 0) {
      strictInfos.push(strictInfo);
    }
    if (isRecord(obj.additionalProperties)) {
      additionalSchemas.push(obj.additionalProperties);
    } else if (typeof obj.additionalProperties === "boolean") {
      hasBooleanAdditional = true;
    }
  }
  if (declared.length === 0) {
    if (
      strictInfos.some((info) =>
        isStrictRequiredKeyRenameCandidate(paramName, info, [])
      )
    ) {
      // `applyStrictRequiredKeyRename` may rename this key to a matching
      // required property with a different key/type (e.g. `userId` -> `user_id`).
      return "defer";
    }
    if (additionalSchemas.length > 0) {
      declared.push(...additionalSchemas);
    } else if (hasBooleanAdditional) {
      return "string";
    } else {
      return "untyped";
    }
  }
  if (declared.length > 1) {
    return "defer";
  }
  return propertyPartialProgressMode(declared[0]);
}

/**
 * True when `toolName` has a strict object schema (`additionalProperties: false`
 * with `required` keys) and `argKeys` contains an undeclared key that matches a
 * missing required property under `applyStrictRequiredKeyRename`'s rules.
 */
export function hasPendingStrictRenameCandidate(
  toolName: string,
  tools: LanguageModelV4FunctionTool[],
  argKeys: string[]
): boolean {
  if (argKeys.length === 0) {
    return false;
  }
  const tool = tools.find((t) => t.name === toolName);
  const schema = unwrapJsonSchema(tool?.inputSchema);
  if (!isRecord(schema)) {
    return false;
  }
  const objects = collectAppliedObjectSchemas(schema);
  const strictInfos = objects
    .map((obj) => getStrictObjectSchemaInfo(obj))
    .filter(
      (info): info is StrictObjectSchemaInfo =>
        info !== null && info.required.length > 0
    );
  if (strictInfos.length === 0) {
    return false;
  }
  return argKeys.some(
    (key) =>
      !isKeyDeclaredOnAnyObject(key, objects) &&
      strictInfos.some((info) =>
        isStrictRequiredKeyRenameCandidate(key, info, argKeys)
      )
  );
}

const untypedPartialProgressMode: Qwen3CoderPartialProgressModeOf = () =>
  "untyped";

/** Partial-progress streamability of each parameter of `toolName`. */
export function createQwen3CoderPartialProgressModeOf(
  toolName: string | null | undefined,
  tools: LanguageModelV4FunctionTool[]
): Qwen3CoderPartialProgressModeOf {
  const tool = toolName ? tools.find((t) => t.name === toolName) : undefined;
  const schema = unwrapJsonSchema(tool?.inputSchema);
  if (!isRecord(schema)) {
    return untypedPartialProgressMode;
  }
  const modes = new Map<string, Qwen3CoderPartialProgressMode>();
  return (paramName) => {
    let mode = modes.get(paramName);
    if (mode === undefined) {
      mode = paramPartialProgressMode(schema, paramName);
      modes.set(paramName, mode);
    }
    return mode;
  };
}

const ARRAY_NARROWING_KEYWORDS = [
  "items",
  "prefixItems",
  "additionalItems",
  "contains",
  "minItems",
  "maxItems",
  "uniqueItems",
  "minContains",
  "maxContains",
  "const",
  "enum",
  "allOf",
  "anyOf",
  "oneOf",
  "not",
] as const;

function schemaUnconditionallyMatchesArray(schema: unknown): boolean {
  const unwrapped = unwrapJsonSchema(schema);
  if (unwrapped === true) {
    return true;
  }
  if (!isRecord(unwrapped)) {
    return false;
  }
  if (ARRAY_NARROWING_KEYWORDS.some((key) => key in unwrapped)) {
    return false;
  }
  const { type } = unwrapped;
  if (type === undefined) {
    return Object.keys(unwrapped).length === 0;
  }
  return type === "array" || (Array.isArray(type) && type.includes("array"));
}

function combinatorsAllowArrayType(
  unwrapped: Record<string, unknown>,
  seen: Set<object>
): boolean {
  if ("not" in unwrapped && schemaUnconditionallyMatchesArray(unwrapped.not)) {
    return false;
  }
  if (
    Array.isArray(unwrapped.allOf) &&
    unwrapped.allOf.length > 0 &&
    !unwrapped.allOf.every((branch) =>
      schemaAllowsArrayType(branch, new Set(seen))
    )
  ) {
    return false;
  }
  for (const key of ["anyOf", "oneOf"] as const) {
    const branches = unwrapped[key];
    if (
      Array.isArray(branches) &&
      branches.length > 0 &&
      !branches.some((branch) => schemaAllowsArrayType(branch, new Set(seen)))
    ) {
      return false;
    }
  }
  return true;
}

function schemaAllowsArrayType(
  schema: unknown,
  seen = new Set<object>()
): boolean {
  const unwrapped = unwrapJsonSchema(schema);
  if (unwrapped === false) {
    return false;
  }
  if (!isRecord(unwrapped)) {
    return true;
  }
  if (seen.has(unwrapped)) {
    return false;
  }
  seen.add(unwrapped);
  if ("const" in unwrapped && !Array.isArray(unwrapped.const)) {
    return false;
  }
  if (
    Array.isArray(unwrapped.enum) &&
    !unwrapped.enum.some((entry) => Array.isArray(entry))
  ) {
    return false;
  }
  const { type } = unwrapped;
  if (
    type !== undefined &&
    type !== "array" &&
    !(Array.isArray(type) && type.includes("array"))
  ) {
    return false;
  }
  if (!combinatorsAllowArrayType(unwrapped, seen)) {
    return false;
  }
  if (
    "const" in unwrapped ||
    Array.isArray(unwrapped.enum) ||
    type !== undefined
  ) {
    return true;
  }
  const inferred = getSchemaType(unwrapped);
  return inferred === undefined || inferred === "array";
}

function paramAllowsArray(
  schema: Record<string, unknown>,
  paramName: string
): boolean {
  const declared: unknown[] = [];
  const additionalSchemas: Record<string, unknown>[] = [];
  let hasFalseAdditional = false;
  for (const obj of collectAppliedObjectSchemas(schema)) {
    const { properties } = obj;
    if (isRecord(properties) && Object.hasOwn(properties, paramName)) {
      declared.push(properties[paramName]);
    }
    declared.push(...getPatternSchemasForKey(obj.patternProperties, paramName));
    if (isRecord(obj.additionalProperties)) {
      additionalSchemas.push(obj.additionalProperties);
    } else if (obj.additionalProperties === false) {
      hasFalseAdditional = true;
    }
  }
  if (declared.length === 0) {
    if (additionalSchemas.length > 0) {
      return additionalSchemas.every((s) => schemaAllowsArrayType(s));
    }
    return !hasFalseAdditional;
  }
  return declared.every((propertySchema) =>
    schemaAllowsArrayType(propertySchema)
  );
}

const untypedParamAllowsArray: (paramName: string) => boolean = () => true;

/** Whether duplicate `<parameter=name>` tags may promote `name` to an array. */
export function createQwen3CoderParamAllowsArrayOf(
  toolName: string | null | undefined,
  tools: LanguageModelV4FunctionTool[]
): (paramName: string) => boolean {
  const tool = toolName ? tools.find((t) => t.name === toolName) : undefined;
  const schema = unwrapJsonSchema(tool?.inputSchema);
  if (!isRecord(schema)) {
    return untypedParamAllowsArray;
  }
  const cache = new Map<string, boolean>();
  return (paramName) => {
    let allowed = cache.get(paramName);
    if (allowed === undefined) {
      allowed = paramAllowsArray(schema, paramName);
      cache.set(paramName, allowed);
    }
    return allowed;
  };
}

/** The value kind of each parameter of `toolName`, by its input schema. */
export function createQwen3CoderParamValueKindOf(
  toolName: string | null | undefined,
  tools: LanguageModelV4FunctionTool[]
): Qwen3CoderParamValueKindOf {
  const tool = toolName ? tools.find((t) => t.name === toolName) : undefined;
  const schema = unwrapJsonSchema(tool?.inputSchema);
  if (!isRecord(schema)) {
    return untypedParamValueKind;
  }
  const kinds = new Map<string, Qwen3CoderParamValueKind>();
  return (paramName) => {
    let kind = kinds.get(paramName);
    if (kind === undefined) {
      kind = paramValueKind(schema, paramName);
      kinds.set(paramName, kind);
    }
    return kind;
  };
}

/** Text the coercion parses as JSON when no schema covers the parameter. */
function looksLikeJsonText(text: string): boolean {
  const trimmed = text.trim();
  if (
    !(
      (trimmed.startsWith("{") && trimmed.endsWith("}")) ||
      (trimmed.startsWith("[") && trimmed.endsWith("]"))
    )
  ) {
    return false;
  }
  try {
    JSON.parse(trimmed);
    return true;
  } catch {
    return false;
  }
}

/**
 * A complete value's text, decoded when it is a string the model XML-escaped
 * as a whole. Runs before CDATA unwrapping: a value holding `<![CDATA[`
 * holds a `<`, so it is never decoded and CDATA content stays verbatim.
 */
export function decodeQwen3CoderParamValueText(
  kind: Qwen3CoderParamValueKind,
  text: string
): string {
  if (kind === "json" || (kind === "untyped" && looksLikeJsonText(text))) {
    return text;
  }
  return decodeIfFullyXmlEscaped(text);
}

const UNTYPED_BOOLEAN_PREFIX_RE =
  /^(?:t(?:r(?:u(?:e\s*)?)?)?|f(?:a(?:l(?:s(?:e\s*)?)?)?)?)$/i;
const UNTYPED_NUMERIC_PREFIX_RE = /^-?(?:\d+(?:\.\d*)?(?:[eE][+-]?\d*)?)?\s*$/;

/**
 * Whether a partial `untyped` value may still coerce to a JSON array,
 * object, boolean or number once complete (see `coerceStringWithoutSchema`),
 * so streaming it as a JSON string now would not extend to the final input.
 */
export function mayCoerceUntypedParamValue(partial: string): boolean {
  const trimmedStart = partial.trimStart();
  return (
    trimmedStart.length === 0 ||
    trimmedStart.startsWith("{") ||
    trimmedStart.startsWith("[") ||
    UNTYPED_BOOLEAN_PREFIX_RE.test(trimmedStart) ||
    UNTYPED_NUMERIC_PREFIX_RE.test(trimmedStart)
  );
}

/**
 * For a value still streaming in, the prefix the final string value is sure
 * to start with, or `null` when its final representation is not yet known to
 * be a JSON string (`json`, or an `untyped` value that may coerce to a
 * structured JSON value, boolean or number). A `<` with no `>` after it may
 * still turn into the markup that ends the value (`</parameter`,
 * `<tool_call`), so text from that `<` on is held back.
 */
export function stableQwen3CoderParamValuePrefix(
  partial: string,
  kind: Qwen3CoderParamValueKind = "string"
): string | null {
  if (
    kind === "json" ||
    (kind === "untyped" && mayCoerceUntypedParamValue(partial))
  ) {
    return null;
  }
  const open = partial.indexOf("<", partial.lastIndexOf(">") + 1);
  const settled = open === -1 ? partial : partial.slice(0, open);
  const prefix = stableFullyXmlEscapedPrefix(settled);
  if (kind === "untyped" && mayCoerceUntypedParamValue(prefix)) {
    return null;
  }
  return prefix;
}
