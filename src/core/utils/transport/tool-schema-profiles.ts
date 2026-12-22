import {
  compileSafePatternPropertyRegex,
  isExternalSchemaRef,
  resolveSchemaRef,
} from "../../../schema-coerce";
import { stripControlAndBidiSequences } from "../security/untrusted-tool-metadata";

export type SchemaFidelity = "exact" | "reversible" | "lossy" | "unsupported";

export type SchemaEnforcement = "wire" | "runtime" | "rejected";

export type SchemaDecoder = (rawWireArgs: unknown) => unknown;

export interface ToolSchemaDiagnostic {
  code: string;
  distinction_lost?: boolean;
  enforcement: SchemaEnforcement;
  fidelity: SchemaFidelity;
  hint?: string;
  message: string;
  path: string;
  severity: "error" | "info" | "warning";
}

export type ToolSchemaTargetProfileId =
  | "anthropic.messages.tool.strict.raw"
  | "cohere.v2.chat.strict_tools"
  | "deepseek.beta.chat.function.strict"
  | "middleware.prompt.default"
  | "openai.responses.function.strict";

export interface ToolSchemaTargetProfile {
  droppedKeywords: readonly string[];
  endpoint: string;
  id: ToolSchemaTargetProfileId;
  mode: string;
  provider: string;
  requiresAllPropertiesRequired: boolean;
  requiresClosedObjects: boolean;
  supportedStringFormats: readonly string[] | "all";
  supportsAllOf: boolean;
  supportsEmptyObjectNoArg: boolean;
  supportsNot: boolean;
  supportsOneOf: boolean;
  supportsOpenMap: boolean;
  supportsOptionalNullableUnderRequiredAll: boolean;
  supportsRootUnion: boolean;
  verifiedAt: string;
}

export interface ToolSchemaCompileOptions {
  /**
   * When `false` (default), lossy diagnostics such as optional-nullable
   * missing-vs-null state collapse (`C05`) fail compilation (`ok: false`).
   * Set to `true` only when the caller explicitly accepts lossy lowering.
   */
  allowLossy?: boolean;
  /**
   * Strip ANSI/bidi/zero-width characters from metadata fields in the compiled
   * wire schema (default: `true`). Never mutates the source schema.
   */
  sanitizeMetadata?: boolean;
}

export interface ToolSchemaCompileResult {
  decoder: SchemaDecoder;
  diagnostics: ToolSchemaDiagnostic[];
  fidelity: SchemaFidelity;
  fingerprint: string;
  hasLossyDiagnostics: boolean;
  nullSentinelPaths: string[];
  ok: boolean;
  profile: ToolSchemaTargetProfile;
  targetId: ToolSchemaTargetProfileId;
  wireSchema?: Record<string, unknown>;
}

export const TOOL_SCHEMA_TARGET_PROFILES: Readonly<
  Record<ToolSchemaTargetProfileId, ToolSchemaTargetProfile>
> = Object.freeze({
  "middleware.prompt.default": Object.freeze({
    id: "middleware.prompt.default",
    provider: "ai-sdk-tool-call-middleware",
    endpoint: "prompt-middleware",
    mode: "canonical",
    verifiedAt: "2026-12-18",
    requiresClosedObjects: false,
    requiresAllPropertiesRequired: false,
    supportsOptionalNullableUnderRequiredAll: true,
    supportsEmptyObjectNoArg: true,
    supportsRootUnion: true,
    supportsOneOf: true,
    supportsAllOf: true,
    supportsNot: true,
    supportsOpenMap: true,
    supportedStringFormats: "all",
    droppedKeywords: [],
  }),
  "openai.responses.function.strict": Object.freeze({
    id: "openai.responses.function.strict",
    provider: "openai",
    endpoint: "responses.function",
    mode: "strict",
    verifiedAt: "2026-12-18",
    requiresClosedObjects: true,
    requiresAllPropertiesRequired: true,
    supportsOptionalNullableUnderRequiredAll: false,
    supportsEmptyObjectNoArg: true,
    supportsRootUnion: false,
    supportsOneOf: false,
    supportsAllOf: true,
    supportsNot: false,
    supportsOpenMap: false,
    supportedStringFormats: [
      "date-time",
      "time",
      "date",
      "duration",
      "email",
      "hostname",
      "ipv4",
      "ipv6",
      "uuid",
    ],
    droppedKeywords: [],
  }),
  "deepseek.beta.chat.function.strict": Object.freeze({
    id: "deepseek.beta.chat.function.strict",
    provider: "deepseek",
    endpoint: "beta.chat.function",
    mode: "strict",
    verifiedAt: "2026-12-18",
    requiresClosedObjects: true,
    requiresAllPropertiesRequired: true,
    supportsOptionalNullableUnderRequiredAll: false,
    supportsEmptyObjectNoArg: true,
    supportsRootUnion: false,
    supportsOneOf: false,
    supportsAllOf: true,
    supportsNot: false,
    supportsOpenMap: false,
    supportedStringFormats: ["email", "hostname", "ipv4", "ipv6", "uuid"],
    droppedKeywords: ["minLength", "maxLength", "minItems", "maxItems"],
  }),
  "anthropic.messages.tool.strict.raw": Object.freeze({
    id: "anthropic.messages.tool.strict.raw",
    provider: "anthropic",
    endpoint: "messages.tool",
    mode: "strict.raw",
    verifiedAt: "2026-12-18",
    requiresClosedObjects: true,
    requiresAllPropertiesRequired: false,
    supportsOptionalNullableUnderRequiredAll: true,
    supportsEmptyObjectNoArg: true,
    supportsRootUnion: false,
    supportsOneOf: false,
    supportsAllOf: true,
    supportsNot: false,
    supportsOpenMap: false,
    supportedStringFormats: [
      "date-time",
      "time",
      "date",
      "duration",
      "email",
      "hostname",
      "uri",
      "ipv4",
      "ipv6",
      "uuid",
    ],
    droppedKeywords: [
      "minimum",
      "maximum",
      "exclusiveMinimum",
      "exclusiveMaximum",
      "multipleOf",
      "minLength",
      "maxLength",
    ],
  }),
  "cohere.v2.chat.strict_tools": Object.freeze({
    id: "cohere.v2.chat.strict_tools",
    provider: "cohere",
    endpoint: "v2.chat",
    mode: "strict_tools",
    verifiedAt: "2026-12-18",
    requiresClosedObjects: true,
    requiresAllPropertiesRequired: false,
    supportsOptionalNullableUnderRequiredAll: true,
    supportsEmptyObjectNoArg: false,
    supportsRootUnion: false,
    supportsOneOf: false,
    supportsAllOf: false,
    supportsNot: false,
    supportsOpenMap: false,
    supportedStringFormats: [
      "date-time",
      "time",
      "date",
      "email",
      "ipv4",
      "ipv6",
      "uuid",
    ],
    droppedKeywords: [],
  }),
});

const FIDELITY_RANK: Record<SchemaFidelity, number> = {
  exact: 0,
  reversible: 1,
  lossy: 2,
  unsupported: 3,
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function schemaExplicitlyAllowsNull(
  schema: unknown,
  rootSchema: unknown
): boolean {
  const resolved = resolveSchemaRef(schema, rootSchema);
  if (!isRecord(resolved)) {
    return false;
  }
  if (resolved.type === "null") {
    return true;
  }
  if (Array.isArray(resolved.type) && resolved.type.includes("null")) {
    return true;
  }
  if (Array.isArray(resolved.enum) && resolved.enum.includes(null)) {
    return true;
  }
  if (resolved.const === null) {
    return true;
  }
  for (const key of ["anyOf", "oneOf"] as const) {
    const branches = resolved[key];
    if (
      Array.isArray(branches) &&
      branches.some((branch) => schemaExplicitlyAllowsNull(branch, rootSchema))
    ) {
      return true;
    }
  }
  return false;
}

function widenSchemaForNullSentinel(
  wirePropSchema: Record<string, unknown>
): Record<string, unknown> {
  if (
    typeof wirePropSchema.$ref === "string" ||
    Object.hasOwn(wirePropSchema, "const") ||
    Array.isArray(wirePropSchema.allOf) ||
    Array.isArray(wirePropSchema.oneOf)
  ) {
    return { anyOf: [wirePropSchema, { type: "null" }] };
  }

  if (Array.isArray(wirePropSchema.anyOf)) {
    return {
      ...wirePropSchema,
      anyOf: [...wirePropSchema.anyOf, { type: "null" }],
    };
  }

  const widened: Record<string, unknown> = { ...wirePropSchema };
  if (typeof widened.type === "string") {
    widened.type = [widened.type, "null"];
  } else if (Array.isArray(widened.type) && !widened.type.includes("null")) {
    widened.type = [...widened.type, "null"];
  } else if (widened.type === undefined && !Array.isArray(widened.enum)) {
    return { anyOf: [wirePropSchema, { type: "null" }] };
  }

  if (Array.isArray(widened.enum) && !widened.enum.includes(null)) {
    widened.enum = [...widened.enum, null];
  }
  return widened;
}

export interface CompileContext {
  allowLossy: boolean;
  diagnostics: ToolSchemaDiagnostic[];
  nullSentinelPaths: string[];
  profile: ToolSchemaTargetProfile;
  rootSchema: Record<string, unknown>;
  sentinelKeysBySchema: WeakMap<Record<string, unknown>, Set<string>>;
}

export function rejectDiag(
  ctx: CompileContext,
  path: string,
  code: string,
  message: string,
  hint?: string
): void {
  ctx.diagnostics.push({
    path,
    code,
    severity: "error",
    fidelity: "unsupported",
    enforcement: "rejected",
    message,
    ...(hint ? { hint } : {}),
  });
}

export function reversibleDiag(
  ctx: CompileContext,
  path: string,
  code: string,
  severity: "info" | "warning",
  enforcement: "runtime" | "wire",
  message: string
): void {
  ctx.diagnostics.push({
    path,
    code,
    severity,
    fidelity: "reversible",
    enforcement,
    message,
  });
}

export function collectRequiredKeySet(
  rawRequired: unknown,
  rawProperties: Record<string, unknown>,
  path: string,
  ctx: CompileContext
): Set<string> {
  const requiredSet = new Set<string>();
  if (!Array.isArray(rawRequired)) {
    return requiredSet;
  }
  for (const reqKey of rawRequired) {
    if (typeof reqKey !== "string") {
      continue;
    }
    if (requiredSet.has(reqKey)) {
      reversibleDiag(
        ctx,
        `${path}.required`,
        "DUPLICATE_REQUIRED_KEY",
        "info",
        "wire",
        `Duplicate required property "${reqKey}" was deduplicated.`
      );
    }
    requiredSet.add(reqKey);
    if (!Object.hasOwn(rawProperties, reqKey)) {
      ctx.diagnostics.push({
        path: `${path}.${reqKey}`,
        code: "REQUIRED_PROPERTY_MISSING_FROM_PROPERTIES",
        severity: "warning",
        fidelity: "lossy",
        enforcement: "runtime",
        message: `Required property "${reqKey}" is not declared in properties.`,
      });
    }
  }
  return requiredSet;
}

export function compileOptionalPropertyForRequiredAll(
  parentObjectSchema: Record<string, unknown>,
  propKey: string,
  propPath: string,
  rawProp: unknown,
  compiledProp: Record<string, unknown>,
  ctx: CompileContext
): Record<string, unknown> {
  const allowsNull = schemaExplicitlyAllowsNull(rawProp, ctx.rootSchema);
  if (allowsNull && !ctx.profile.supportsOptionalNullableUnderRequiredAll) {
    ctx.diagnostics.push({
      path: propPath,
      code: "OPTIONAL_NULLABLE_STATE_COLLAPSE",
      severity: ctx.allowLossy ? "warning" : "error",
      fidelity: "lossy",
      enforcement: ctx.allowLossy ? "runtime" : "rejected",
      distinction_lost: true,
      message: `Optional nullable property "${propKey}" collapses missing vs explicit null under required-all strict mode "${ctx.profile.id}".`,
      hint: "Use an explicit tagged patch object (e.g. { op: 'keep' | 'clear' | 'set', value? }) or opt in with allowLossy: true.",
    });
    return compiledProp;
  }
  ctx.nullSentinelPaths.push(propPath);
  let sentinelSet = ctx.sentinelKeysBySchema.get(parentObjectSchema);
  if (!sentinelSet) {
    sentinelSet = new Set<string>();
    ctx.sentinelKeysBySchema.set(parentObjectSchema, sentinelSet);
  }
  sentinelSet.add(propKey);
  reversibleDiag(
    ctx,
    propPath,
    "OPTIONAL_FIELD_NULL_SENTINEL",
    "info",
    "wire",
    `Optional non-nullable property "${propKey}" lowered to nullable wire sentinel; decoder strips null back to missing.`
  );
  return widenSchemaForNullSentinel(compiledProp);
}

export function compileScalarKey(
  key: string,
  value: unknown,
  out: Record<string, unknown>,
  path: string,
  ctx: CompileContext
): void {
  if (
    (key === "description" || key === "title" || key === "$comment") &&
    typeof value === "string" &&
    stripControlAndBidiSequences(value) !== value
  ) {
    reversibleDiag(
      ctx,
      `${path}.${key}`,
      "UNTRUSTED_METADATA_CONTROL_CHARS",
      "warning",
      "wire",
      `Control/bidi/zero-width spoofing characters detected in "${key}".`
    );
  }
  if (ctx.profile.droppedKeywords.includes(key)) {
    reversibleDiag(
      ctx,
      `${path}.${key}`,
      "KEYWORD_LOWERED_TO_RUNTIME",
      "info",
      "runtime",
      `Keyword "${key}" is not enforced on wire by "${ctx.profile.id}" and will be enforced at runtime.`
    );
    return;
  }
  if (key === "format" && typeof value === "string") {
    if (
      ctx.profile.supportedStringFormats !== "all" &&
      !ctx.profile.supportedStringFormats.includes(value)
    ) {
      reversibleDiag(
        ctx,
        `${path}.format`,
        "UNSUPPORTED_FORMAT_DROPPED",
        "warning",
        "runtime",
        `String format "${value}" is unsupported on wire by "${ctx.profile.id}" and will be enforced at runtime.`
      );
      return;
    }
    out.format = value;
    return;
  }
  if (key === "pattern" && typeof value === "string") {
    if (!compileSafePatternPropertyRegex(value)) {
      rejectDiag(
        ctx,
        `${path}.pattern`,
        "UNSAFE_PATTERN_REGEX",
        `Regex pattern "${value}" rejected as unsafe (ReDoS/invalid).`
      );
      return;
    }
    out.pattern = value;
    return;
  }
  out[key] = value;
}

function describeNonRecordNode(node: unknown): string {
  if (node === null) {
    return "null";
  }
  if (Array.isArray(node)) {
    return "array";
  }
  return typeof node;
}

export function isObjectSchemaNode(node: Record<string, unknown>): boolean {
  return (
    node.type === "object" ||
    (Array.isArray(node.type) && node.type.includes("object")) ||
    isRecord(node.properties) ||
    isRecord(node.patternProperties)
  );
}

export function validateNodePreconditions(
  node: unknown,
  path: string,
  depth: number,
  maxDepth: number,
  isRoot: boolean,
  ctx: CompileContext
): node is Record<string, unknown> {
  if (depth > maxDepth) {
    rejectDiag(
      ctx,
      path,
      "SCHEMA_DEPTH_LIMIT_EXCEEDED",
      `Schema nesting depth exceeded limit (${maxDepth}).`
    );
    return false;
  }
  if (typeof node === "boolean") {
    rejectDiag(
      ctx,
      path,
      "BOOLEAN_SUBSCHEMA_UNSUPPORTED",
      `Bare boolean schema (${String(node)}) is unsupported in compiled tool contracts.`
    );
    return false;
  }
  if (!isRecord(node)) {
    rejectDiag(
      ctx,
      path,
      "INVALID_SOURCE_SCHEMA",
      `Expected a JSON Schema object at "${path}", received ${describeNonRecordNode(node)}.`
    );
    return false;
  }
  if (typeof node.$ref === "string" && isExternalSchemaRef(node.$ref)) {
    rejectDiag(
      ctx,
      path,
      "EXTERNAL_REF_FORBIDDEN",
      `External $ref "${node.$ref}" is forbidden (fail-closed).`
    );
    return false;
  }
  if (
    isRoot &&
    !ctx.profile.supportsRootUnion &&
    (Array.isArray(node.anyOf) ||
      Array.isArray(node.oneOf) ||
      Array.isArray(node.allOf))
  ) {
    rejectDiag(
      ctx,
      path,
      "ROOT_COMBINATOR_UNSUPPORTED",
      `Root-level union/combinator is unsupported by target "${ctx.profile.id}".`,
      "Wrap the union inside a root object property or use a flat tagged object."
    );
    return false;
  }
  return true;
}

export function computeWorstFidelity(
  diagnostics: readonly ToolSchemaDiagnostic[]
): SchemaFidelity {
  let worst: SchemaFidelity = "exact";
  for (const diag of diagnostics) {
    if (FIDELITY_RANK[diag.fidelity] > FIDELITY_RANK[worst]) {
      worst = diag.fidelity;
    }
  }
  return worst;
}
