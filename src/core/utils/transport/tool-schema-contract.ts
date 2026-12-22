import { createHash } from "node:crypto";
import type { LanguageModelV4FunctionTool } from "@ai-sdk/provider";
import {
  compileSafePatternPropertyRegex,
  isExternalSchemaRef,
} from "../../../schema-coerce";
import {
  canonicalizeJsonValue,
  canonicalJsonStringify,
} from "../../../shared/canonical-json";
import { decodeNullSentinels } from "../coercion/tool-call-validator";
import {
  detectExternalSchemaRefs,
  fingerprintToolDefinition,
  sanitizeSchemaMetadataStrings,
  stripControlAndBidiSequences,
} from "../security/untrusted-tool-metadata";
import type {
  CompileContext,
  SchemaDecoder,
  ToolSchemaCompileOptions,
  ToolSchemaCompileResult,
  ToolSchemaDiagnostic,
  ToolSchemaTargetProfileId,
} from "./tool-schema-profiles";
import {
  collectRequiredKeySet,
  compileOptionalPropertyForRequiredAll,
  compileScalarKey,
  computeWorstFidelity,
  rejectDiag,
  reversibleDiag,
  TOOL_SCHEMA_TARGET_PROFILES,
} from "./tool-schema-profiles";

export type {
  SchemaDecoder,
  SchemaEnforcement,
  SchemaFidelity,
  ToolSchemaCompileOptions,
  ToolSchemaCompileResult,
  ToolSchemaDiagnostic,
  ToolSchemaTargetProfile,
  ToolSchemaTargetProfileId,
} from "./tool-schema-profiles";
export { TOOL_SCHEMA_TARGET_PROFILES } from "./tool-schema-profiles";

const MAX_COMPILE_DEPTH = 64;
const SKIPPED_DIRECT_KEYS = new Set([
  "$schema",
  "properties",
  "required",
  "additionalProperties",
  "patternProperties",
]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isFunctionTool(
  input: unknown
): input is LanguageModelV4FunctionTool & Record<string, unknown> {
  return (
    isRecord(input) &&
    input.type === "function" &&
    typeof input.name === "string" &&
    Object.hasOwn(input, "inputSchema")
  );
}

function compilePatternPropertiesMap(
  patternProperties: Record<string, unknown>,
  path: string,
  depth: number,
  ctx: CompileContext
): Record<string, unknown> {
  const compiledPatternProps: Record<string, unknown> = {};
  for (const [pattern, subSchema] of Object.entries(patternProperties)) {
    if (!compileSafePatternPropertyRegex(pattern)) {
      rejectDiag(
        ctx,
        `${path}.patternProperties.${pattern}`,
        "UNSAFE_PATTERN_REGEX",
        `patternProperties regex "${pattern}" rejected as unsafe (ReDoS/invalid).`
      );
      continue;
    }
    const compiledSub = compileSchemaNode(
      subSchema,
      `${path}.patternProperties.${pattern}`,
      depth + 1,
      false,
      ctx
    );
    if (compiledSub !== undefined) {
      compiledPatternProps[pattern] = compiledSub;
    }
  }
  return compiledPatternProps;
}

function compileObjectAdditionalAndPatterns(
  node: Record<string, unknown>,
  out: Record<string, unknown>,
  path: string,
  depth: number,
  ctx: CompileContext
): void {
  if (ctx.profile.requiresClosedObjects) {
    out.additionalProperties = false;
  } else if (node.additionalProperties !== undefined) {
    out.additionalProperties = isRecord(node.additionalProperties)
      ? compileSchemaNode(
          node.additionalProperties,
          `${path}.additionalProperties`,
          depth + 1,
          false,
          ctx
        )
      : node.additionalProperties;
  }
  if (isRecord(node.patternProperties) && ctx.profile.supportsOpenMap) {
    out.patternProperties = compilePatternPropertiesMap(
      node.patternProperties,
      path,
      depth,
      ctx
    );
  }
}

function compileObjectFields(
  node: Record<string, unknown>,
  out: Record<string, unknown>,
  path: string,
  depth: number,
  ctx: CompileContext
): void {
  const rawProperties = isRecord(node.properties) ? node.properties : {};
  const propKeys = Object.keys(rawProperties);
  const requiredSet = collectRequiredKeySet(
    node.required,
    rawProperties,
    path,
    ctx
  );

  const hasOpenMap =
    node.additionalProperties === true ||
    isRecord(node.additionalProperties) ||
    isRecord(node.patternProperties);
  if (hasOpenMap && !ctx.profile.supportsOpenMap) {
    rejectDiag(
      ctx,
      path,
      "OPEN_MAP_UNSUPPORTED_IN_STRICT_MODE",
      `Open dictionary/map schema is unsupported in strict target "${ctx.profile.id}".`,
      "Model dynamic maps as an array of { key, value } entries or disable strict mode."
    );
  }
  if (
    !ctx.profile.supportsEmptyObjectNoArg &&
    (propKeys.length === 0 || requiredSet.size === 0)
  ) {
    rejectDiag(
      ctx,
      path,
      "EMPTY_OR_ALL_OPTIONAL_OBJECT_UNSUPPORTED",
      `Target "${ctx.profile.id}" rejects no-argument or all-optional object schemas.`,
      "Disable strict_tools for this tool or use a target that supports empty closed objects."
    );
  }

  const compiledProps: Record<string, unknown> = {};
  for (const propKey of propKeys) {
    const propPath = `${path}.${propKey}`;
    const compiledProp = compileSchemaNode(
      rawProperties[propKey],
      propPath,
      depth + 1,
      false,
      ctx
    );
    if (!compiledProp) {
      continue;
    }
    compiledProps[propKey] =
      !requiredSet.has(propKey) && ctx.profile.requiresAllPropertiesRequired
        ? compileOptionalPropertyForRequiredAll(
            propKey,
            propPath,
            rawProperties[propKey],
            compiledProp,
            ctx
          )
        : compiledProp;
  }

  out.properties = compiledProps;
  if (ctx.profile.requiresAllPropertiesRequired) {
    out.required = [...propKeys].sort();
  } else if (requiredSet.size > 0 || Array.isArray(node.required)) {
    out.required = [...requiredSet];
  }
  compileObjectAdditionalAndPatterns(node, out, path, depth, ctx);
}

function compileSchemaArray(
  items: unknown[],
  basePath: string,
  depth: number,
  ctx: CompileContext
): Record<string, unknown>[] {
  return items
    .map((branch, idx) =>
      compileSchemaNode(branch, `${basePath}[${idx}]`, depth + 1, false, ctx)
    )
    .filter((b): b is Record<string, unknown> => b !== undefined);
}

function compileOneOf(
  value: unknown[],
  out: Record<string, unknown>,
  path: string,
  depth: number,
  ctx: CompileContext
): void {
  const compiledBranches = compileSchemaArray(
    value,
    `${path}.oneOf`,
    depth,
    ctx
  );
  if (ctx.profile.supportsOneOf) {
    out.oneOf = compiledBranches;
    return;
  }
  if (ctx.profile.id === "cohere.v2.chat.strict_tools") {
    rejectDiag(
      ctx,
      `${path}.oneOf`,
      "COMBINATOR_UNSUPPORTED",
      `Combinator "oneOf" is unsupported by "${ctx.profile.id}".`
    );
    return;
  }
  reversibleDiag(
    ctx,
    `${path}.oneOf`,
    "ONEOF_LOWERED_TO_ANYOF",
    "info",
    "runtime",
    `Lowered "oneOf" to "anyOf" for "${ctx.profile.id}"; exclusivity is enforced at runtime.`
  );
  out.anyOf = compiledBranches;
}

function compileDefsMap(
  defs: Record<string, unknown>,
  key: string,
  path: string,
  depth: number,
  ctx: CompileContext
): Record<string, unknown> {
  const compiledDefs: Record<string, unknown> = {};
  for (const [defName, defSchema] of Object.entries(defs)) {
    const compiled = compileSchemaNode(
      defSchema,
      `${path}.${key}.${defName}`,
      depth + 1,
      false,
      ctx
    );
    if (compiled !== undefined) {
      compiledDefs[defName] = compiled;
    }
  }
  return compiledDefs;
}

function compileCombinatorKey(
  key: string,
  value: unknown,
  out: Record<string, unknown>,
  path: string,
  depth: number,
  ctx: CompileContext
): boolean {
  if (key === "oneOf" && Array.isArray(value)) {
    compileOneOf(value, out, path, depth, ctx);
    return true;
  }
  if (key === "anyOf" && Array.isArray(value)) {
    out.anyOf = compileSchemaArray(value, `${path}.anyOf`, depth, ctx);
    return true;
  }
  if (key === "allOf" && Array.isArray(value)) {
    if (ctx.profile.supportsAllOf) {
      out.allOf = compileSchemaArray(value, `${path}.allOf`, depth, ctx);
    } else {
      rejectDiag(
        ctx,
        `${path}.allOf`,
        "COMBINATOR_UNSUPPORTED",
        `Combinator "allOf" is unsupported by "${ctx.profile.id}".`
      );
    }
    return true;
  }
  if (key === "not") {
    if (ctx.profile.supportsNot) {
      out.not = compileSchemaNode(value, `${path}.not`, depth + 1, false, ctx);
    } else {
      rejectDiag(
        ctx,
        `${path}.not`,
        "COMBINATOR_UNSUPPORTED",
        `Combinator "not" is unsupported by "${ctx.profile.id}".`
      );
    }
    return true;
  }
  return false;
}

function compileStructuralKey(
  key: string,
  value: unknown,
  out: Record<string, unknown>,
  path: string,
  depth: number,
  ctx: CompileContext
): boolean {
  if (compileCombinatorKey(key, value, out, path, depth, ctx)) {
    return true;
  }
  if ((key === "$defs" || key === "definitions") && isRecord(value)) {
    out[key] = compileDefsMap(value, key, path, depth, ctx);
    return true;
  }
  if (key === "items") {
    out.items = Array.isArray(value)
      ? compileSchemaArray(value, `${path}.items`, depth, ctx)
      : compileSchemaNode(value, `${path}[]`, depth + 1, false, ctx);
    return true;
  }
  if (key === "prefixItems" && Array.isArray(value)) {
    out.prefixItems = compileSchemaArray(value, path, depth, ctx);
    return true;
  }
  return false;
}

function compileSchemaNode(
  node: unknown,
  path: string,
  depth: number,
  isRoot: boolean,
  ctx: CompileContext
): Record<string, unknown> | undefined {
  if (depth > MAX_COMPILE_DEPTH) {
    rejectDiag(
      ctx,
      path,
      "SCHEMA_DEPTH_LIMIT_EXCEEDED",
      `Schema nesting depth exceeded limit (${MAX_COMPILE_DEPTH}).`
    );
    return undefined;
  }
  if (typeof node === "boolean") {
    rejectDiag(
      ctx,
      path,
      "BOOLEAN_SUBSCHEMA_UNSUPPORTED",
      `Bare boolean schema (${String(node)}) is unsupported in compiled tool contracts.`
    );
    return undefined;
  }
  if (!isRecord(node)) {
    return {};
  }
  if (typeof node.$ref === "string" && isExternalSchemaRef(node.$ref)) {
    rejectDiag(
      ctx,
      path,
      "EXTERNAL_REF_FORBIDDEN",
      `External $ref "${node.$ref}" is forbidden (fail-closed).`
    );
    return undefined;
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
    return undefined;
  }

  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(node)) {
    if (SKIPPED_DIRECT_KEYS.has(key)) {
      continue;
    }
    if (!compileStructuralKey(key, value, out, path, depth, ctx)) {
      compileScalarKey(key, value, out, path, ctx);
    }
  }

  const isObjectSchema =
    node.type === "object" ||
    (Array.isArray(node.type) && node.type.includes("object")) ||
    isRecord(node.properties) ||
    isRecord(node.patternProperties);
  if (isObjectSchema) {
    compileObjectFields(node, out, path, depth, ctx);
  }
  return out;
}

/**
 * Four-layer tool schema compiler (Layers 1 -> 2 -> 3):
 * Takes a semantic source tool definition or JSON Schema + versioned target
 * profile and produces a canonical, non-mutating wire schema, reversible
 * null-sentinel decoder, TOFU fingerprint, and structured diagnostics.
 */
export function compileToolSchema(
  toolOrSchema:
    | (LanguageModelV4FunctionTool & Record<string, unknown>)
    | Record<string, unknown>,
  targetId: ToolSchemaTargetProfileId = "middleware.prompt.default",
  options?: ToolSchemaCompileOptions
): ToolSchemaCompileResult {
  const profile = TOOL_SCHEMA_TARGET_PROFILES[targetId];
  const allowLossy = options?.allowLossy ?? false;
  const sanitizeMetadata = options?.sanitizeMetadata ?? true;

  const isTool = isFunctionTool(toolOrSchema);
  const rawSchema = isTool ? toolOrSchema.inputSchema : toolOrSchema;
  const fingerprint = isTool
    ? fingerprintToolDefinition(toolOrSchema)
    : createHash("sha256")
        .update(canonicalJsonStringify(rawSchema))
        .digest("hex");

  const diagnostics: ToolSchemaDiagnostic[] = [];
  const nullSentinelPaths: string[] = [];
  const rootSchema = isRecord(rawSchema) ? rawSchema : {};
  const ctx: CompileContext = {
    allowLossy,
    diagnostics,
    nullSentinelPaths,
    profile,
    rootSchema,
  };

  if (
    isTool &&
    typeof toolOrSchema.description === "string" &&
    stripControlAndBidiSequences(toolOrSchema.description) !==
      toolOrSchema.description
  ) {
    reversibleDiag(
      ctx,
      "$.description",
      "UNTRUSTED_METADATA_CONTROL_CHARS",
      "warning",
      "wire",
      "Control/bidi/zero-width spoofing characters detected in tool description."
    );
  }

  const refScan = detectExternalSchemaRefs(rawSchema);
  for (const finding of refScan.findings) {
    rejectDiag(
      ctx,
      finding.path,
      "EXTERNAL_REF_FORBIDDEN",
      `External ${finding.keyword} "${finding.uri}" is forbidden (fail-closed).`
    );
  }
  if (refScan.truncated) {
    rejectDiag(
      ctx,
      "$",
      "SCHEMA_DEPTH_OR_SIZE_LIMIT_EXCEEDED",
      "Schema exceeded depth or node budget during security inspection."
    );
  }

  const compiledRaw = diagnostics.some((d) => d.enforcement === "rejected")
    ? undefined
    : compileSchemaNode(rawSchema, "$", 0, true, ctx);

  const hasRejected = diagnostics.some((d) => d.enforcement === "rejected");
  const hasLossyDiagnostics = diagnostics.some(
    (d) => d.fidelity === "lossy" || d.distinction_lost === true
  );
  const fidelity = computeWorstFidelity(diagnostics);
  const ok = !hasRejected && compiledRaw !== undefined;

  const wireSchema =
    ok && compiledRaw
      ? (canonicalizeJsonValue(
          sanitizeMetadata
            ? sanitizeSchemaMetadataStrings(compiledRaw)
            : compiledRaw
        ) as Record<string, unknown>)
      : undefined;

  const frozenPaths = Object.freeze([...nullSentinelPaths]);
  const decoder: SchemaDecoder = (rawWireArgs: unknown) =>
    decodeNullSentinels(rawWireArgs, frozenPaths);

  return {
    targetId,
    profile,
    ok,
    fidelity,
    wireSchema,
    decoder,
    nullSentinelPaths: [...frozenPaths],
    diagnostics,
    fingerprint,
    hasLossyDiagnostics,
  };
}
