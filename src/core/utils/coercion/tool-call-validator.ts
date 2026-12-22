import type {
  LanguageModelV4Content,
  LanguageModelV4FunctionTool,
  LanguageModelV4StreamPart,
} from "@ai-sdk/provider";
import {
  compileSafePatternPropertyRegex,
  isExternalSchemaRef,
  resolveSchemaRef,
} from "../../../schema-coerce";
import { canonicalJsonStringify } from "../../../shared/canonical-json";
import { isPrototypeSensitiveArgumentKey } from "../security/prototype-sensitive-keys";
import type {
  ToolCallValidationIssue,
  ToolCallValidationMode,
  ToolCallValidationResult,
  ValidateToolCallOptions,
} from "./tool-call-validator-primitives";
import {
  deepJsonEqual,
  formatValidationPath,
  isPlainRecord,
  matchesJsonSchemaType,
  validateNumberKeywords,
  validateStringKeywords,
} from "./tool-call-validator-primitives";

export type {
  ToolCallValidationIssue,
  ToolCallValidationMode,
  ToolCallValidationResult,
  ValidateToolCallOptions,
} from "./tool-call-validator-primitives";
export { decodeNullSentinels } from "./tool-call-validator-primitives";

const DEFAULT_MAX_DEPTH = 64;

interface ValidationContext {
  checkFormats: boolean;
  issues: ToolCallValidationIssue[];
  maxDepth: number;
  rootSchema: unknown;
}

function getPrefixItems(
  schema: Record<string, unknown>
): unknown[] | undefined {
  if (Array.isArray(schema.prefixItems)) {
    return schema.prefixItems;
  }
  if (Array.isArray(schema.items)) {
    return schema.items;
  }
  return undefined;
}

function validateUniqueArrayItems(
  value: unknown[],
  path: string,
  issues: ToolCallValidationIssue[]
): void {
  const seen = new Set<string>();
  for (let i = 0; i < value.length; i += 1) {
    const key = canonicalJsonStringify(value[i]);
    if (seen.has(key)) {
      issues.push({
        path: formatValidationPath(path, i),
        code: "UNIQUE_ITEMS",
        message: `Duplicate array item at index ${i}.`,
        retryable: true,
        retryHint: "Remove duplicate items from the array.",
      });
      return;
    }
    seen.add(key);
  }
}

function validateArrayKeywords(
  value: unknown[],
  schema: Record<string, unknown>,
  path: string,
  depth: number,
  ctx: ValidationContext
): void {
  if (typeof schema.minItems === "number" && value.length < schema.minItems) {
    ctx.issues.push({
      path,
      code: "MIN_ITEMS",
      message: `Array has ${value.length} items; minimum is ${schema.minItems}.`,
      retryable: true,
      retryHint: `Include at least ${schema.minItems} items.`,
    });
  }
  if (typeof schema.maxItems === "number" && value.length > schema.maxItems) {
    ctx.issues.push({
      path,
      code: "MAX_ITEMS",
      message: `Array has ${value.length} items; maximum is ${schema.maxItems}.`,
      retryable: true,
      retryHint: `Provide at most ${schema.maxItems} items.`,
    });
  }
  if (schema.uniqueItems === true) {
    validateUniqueArrayItems(value, path, ctx.issues);
  }

  const prefixItems = getPrefixItems(schema);
  for (let i = 0; i < value.length; i += 1) {
    const itemPath = formatValidationPath(path, i);
    if (prefixItems && i < prefixItems.length) {
      validateNode(value[i], prefixItems[i], itemPath, depth + 1, ctx);
    } else if (prefixItems && schema.items === false) {
      ctx.issues.push({
        path: itemPath,
        code: "ADDITIONAL_ITEMS_FORBIDDEN",
        message: `Array item at index ${i} is not allowed.`,
        retryable: true,
        retryHint: `Provide at most ${prefixItems.length} items.`,
      });
    } else if (schema.items !== undefined && !Array.isArray(schema.items)) {
      validateNode(value[i], schema.items, itemPath, depth + 1, ctx);
    }
  }
}

function validatePatternMatches(
  key: string,
  propValue: unknown,
  patternProperties: Record<string, unknown>,
  propPath: string,
  depth: number,
  ctx: ValidationContext
): boolean {
  let matched = false;
  for (const [pattern, subSchema] of Object.entries(patternProperties)) {
    const regex = compileSafePatternPropertyRegex(pattern);
    if (!regex) {
      ctx.issues.push({
        path: propPath,
        code: "UNSAFE_OR_INVALID_PATTERN",
        message: `Schema patternProperties key "${pattern}" was rejected as unsafe (fail-closed).`,
        retryable: false,
      });
      matched = true;
      continue;
    }
    if (regex.test(key)) {
      matched = true;
      validateNode(propValue, subSchema, propPath, depth + 1, ctx);
    }
  }
  return matched;
}

function validateAdditionalProperty(
  key: string,
  propValue: unknown,
  additionalProperties: unknown,
  propPath: string,
  depth: number,
  ctx: ValidationContext
): void {
  if (additionalProperties === false) {
    ctx.issues.push({
      path: propPath,
      code: "ADDITIONAL_PROPERTY_FORBIDDEN",
      message: `Unexpected property "${key}" is not allowed when additionalProperties is false.`,
      retryable: true,
      retryHint: `Remove unexpected property "${key}".`,
    });
    return;
  }
  if (additionalProperties !== undefined && additionalProperties !== true) {
    validateNode(propValue, additionalProperties, propPath, depth + 1, ctx);
  }
}

function validateObjectBoundsAndRequired(
  value: Record<string, unknown>,
  schema: Record<string, unknown>,
  path: string,
  issues: ToolCallValidationIssue[]
): string[] {
  const keys = Object.keys(value);
  if (
    typeof schema.minProperties === "number" &&
    keys.length < schema.minProperties
  ) {
    issues.push({
      path,
      code: "MIN_PROPERTIES",
      message: `Object has ${keys.length} properties; minimum is ${schema.minProperties}.`,
      retryable: true,
    });
  }
  if (
    typeof schema.maxProperties === "number" &&
    keys.length > schema.maxProperties
  ) {
    issues.push({
      path,
      code: "MAX_PROPERTIES",
      message: `Object has ${keys.length} properties; maximum is ${schema.maxProperties}.`,
      retryable: true,
    });
  }
  if (Array.isArray(schema.required)) {
    for (const reqKey of schema.required) {
      if (typeof reqKey === "string" && !Object.hasOwn(value, reqKey)) {
        issues.push({
          path: formatValidationPath(path, reqKey),
          code: "MISSING_REQUIRED_PROPERTY",
          message: `Missing required property "${reqKey}".`,
          retryable: true,
          retryHint: `Provide required property "${reqKey}".`,
        });
      }
    }
  }
  return keys;
}

function validateObjectKeywords(
  value: Record<string, unknown>,
  schema: Record<string, unknown>,
  path: string,
  depth: number,
  ctx: ValidationContext
): void {
  const keys = validateObjectBoundsAndRequired(value, schema, path, ctx.issues);
  const properties = isPlainRecord(schema.properties) ? schema.properties : {};
  const patternProperties = isPlainRecord(schema.patternProperties)
    ? schema.patternProperties
    : undefined;

  for (const key of keys) {
    const propPath = formatValidationPath(path, key);
    if (isPrototypeSensitiveArgumentKey(key)) {
      ctx.issues.push({
        path: propPath,
        code: "FORBIDDEN_PROTOTYPE_KEY",
        message: `Property "${key}" is forbidden for security reasons.`,
        retryable: true,
      });
      continue;
    }

    let matched = false;
    if (Object.hasOwn(properties, key)) {
      matched = true;
      validateNode(value[key], properties[key], propPath, depth + 1, ctx);
    }
    if (
      patternProperties &&
      validatePatternMatches(
        key,
        value[key],
        patternProperties,
        propPath,
        depth,
        ctx
      )
    ) {
      matched = true;
    }
    if (!matched) {
      validateAdditionalProperty(
        key,
        value[key],
        schema.additionalProperties,
        propPath,
        depth,
        ctx
      );
    }
  }
}

function validateBranchMatches(
  value: unknown,
  branch: unknown,
  path: string,
  depth: number,
  ctx: ValidationContext
): boolean {
  const branchIssues: ToolCallValidationIssue[] = [];
  validateNode(value, branch, path, depth + 1, {
    ...ctx,
    issues: branchIssues,
  });
  return branchIssues.length === 0;
}

function validateCombinators(
  value: unknown,
  schema: Record<string, unknown>,
  path: string,
  depth: number,
  ctx: ValidationContext
): void {
  if (Array.isArray(schema.allOf)) {
    for (const branch of schema.allOf) {
      validateNode(value, branch, path, depth + 1, ctx);
    }
  }

  if (
    Array.isArray(schema.anyOf) &&
    schema.anyOf.length > 0 &&
    !schema.anyOf.some((branch) =>
      validateBranchMatches(value, branch, path, depth, ctx)
    )
  ) {
    ctx.issues.push({
      path,
      code: "ANY_OF_MISMATCH",
      message: "Value did not match any branch in anyOf.",
      retryable: true,
    });
  }

  if (Array.isArray(schema.oneOf) && schema.oneOf.length > 0) {
    const matchedCount = schema.oneOf.filter((branch) =>
      validateBranchMatches(value, branch, path, depth, ctx)
    ).length;
    if (matchedCount !== 1) {
      ctx.issues.push({
        path,
        code: "ONE_OF_MISMATCH",
        message: `Value matched ${matchedCount} branches in oneOf; expected exactly 1.`,
        retryable: true,
      });
    }
  }

  if (
    schema.not !== undefined &&
    validateBranchMatches(value, schema.not, path, depth, ctx)
  ) {
    ctx.issues.push({
      path,
      code: "NOT_SCHEMA_MATCHED",
      message: "Value matched a schema forbidden by `not`.",
      retryable: true,
    });
  }
}

function getAllowedSchemaTypes(schemaType: unknown): string[] {
  if (Array.isArray(schemaType)) {
    return schemaType.filter((t): t is string => typeof t === "string");
  }
  if (typeof schemaType === "string") {
    return [schemaType];
  }
  return [];
}

function describeValueType(value: unknown): string {
  if (value === null) {
    return "null";
  }
  if (Array.isArray(value)) {
    return "array";
  }
  return typeof value;
}

function resolveSchemaForValidation(
  rawSchema: unknown,
  path: string,
  ctx: ValidationContext
): Record<string, unknown> | undefined {
  if (rawSchema === undefined || rawSchema === true) {
    return undefined;
  }
  if (rawSchema === false) {
    ctx.issues.push({
      path,
      code: "SCHEMA_FALSE",
      message: "Value is disallowed by boolean false schema.",
      retryable: true,
    });
    return undefined;
  }
  if (!isPlainRecord(rawSchema)) {
    return undefined;
  }
  if (
    typeof rawSchema.$ref === "string" &&
    isExternalSchemaRef(rawSchema.$ref)
  ) {
    ctx.issues.push({
      path,
      code: "EXTERNAL_REF_FORBIDDEN",
      message: `External $ref "${rawSchema.$ref}" is blocked (fail-closed).`,
      retryable: false,
    });
    return undefined;
  }
  const resolved = resolveSchemaRef(rawSchema, ctx.rootSchema);
  if (resolved === true) {
    return undefined;
  }
  if (resolved === false) {
    ctx.issues.push({
      path,
      code: "SCHEMA_FALSE",
      message: "Value is disallowed by boolean false schema.",
      retryable: true,
    });
    return undefined;
  }
  if (!isPlainRecord(resolved)) {
    ctx.issues.push({
      path,
      code: "UNRESOLVED_REF",
      message: `Schema $ref "${String(rawSchema.$ref)}" could not be resolved locally.`,
      retryable: false,
    });
    return undefined;
  }
  return resolved;
}

function validateNode(
  value: unknown,
  rawSchema: unknown,
  path: string,
  depth: number,
  ctx: ValidationContext
): void {
  if (depth > ctx.maxDepth) {
    ctx.issues.push({
      path,
      code: "MAX_DEPTH_EXCEEDED",
      message: `Validation exceeded maximum nesting depth (${ctx.maxDepth}).`,
      retryable: false,
    });
    return;
  }

  const schema = resolveSchemaForValidation(rawSchema, path, ctx);
  if (!schema) {
    return;
  }

  const allowedTypes = getAllowedSchemaTypes(schema.type);
  if (
    allowedTypes.length > 0 &&
    !allowedTypes.some((expected) => matchesJsonSchemaType(value, expected))
  ) {
    ctx.issues.push({
      path,
      code: "TYPE_MISMATCH",
      message: `Expected type ${allowedTypes.join(" | ")} but received ${describeValueType(value)}.`,
      retryable: true,
      retryHint: `Provide a value of type ${allowedTypes.join(" | ")}.`,
    });
    return;
  }

  if (Object.hasOwn(schema, "const") && !deepJsonEqual(value, schema.const)) {
    ctx.issues.push({
      path,
      code: "CONST_MISMATCH",
      message: `Value must equal constant ${canonicalJsonStringify(schema.const)}.`,
      retryable: true,
      retryHint: `Use exact value ${canonicalJsonStringify(schema.const)}.`,
    });
  }

  if (
    Array.isArray(schema.enum) &&
    !schema.enum.some((candidate) => deepJsonEqual(value, candidate))
  ) {
    ctx.issues.push({
      path,
      code: "ENUM_MISMATCH",
      message: "Value is not one of the allowed enum values.",
      retryable: true,
      retryHint: `Choose one of: ${schema.enum.map((v) => canonicalJsonStringify(v)).join(", ")}.`,
    });
  }

  if (typeof value === "string") {
    validateStringKeywords(value, schema, path, ctx.issues, ctx.checkFormats);
  } else if (typeof value === "number") {
    validateNumberKeywords(value, schema, path, ctx.issues);
  } else if (Array.isArray(value)) {
    validateArrayKeywords(value, schema, path, depth, ctx);
  } else if (isPlainRecord(value)) {
    validateObjectKeywords(value, schema, path, depth, ctx);
  }

  validateCombinators(value, schema, path, depth, ctx);
}

/**
 * Validates parsed tool call arguments against the full semantic source JSON
 * Schema contract (Layer 4). Never mutates `args` or `schema`.
 */
export function validateToolCallArguments(
  args: unknown,
  schema: unknown,
  options?: ValidateToolCallOptions
): ToolCallValidationResult {
  const ctx: ValidationContext = {
    checkFormats: options?.checkFormats ?? true,
    issues: [],
    maxDepth: options?.maxDepth ?? DEFAULT_MAX_DEPTH,
    rootSchema: schema,
  };
  validateNode(args, schema, "$", 0, ctx);
  return {
    valid: ctx.issues.length === 0,
    issues: ctx.issues,
  };
}

type ToolCallLike = Extract<
  LanguageModelV4Content | LanguageModelV4StreamPart,
  { type: "tool-call" }
>;

/**
 * Validates a coerced `tool-call` part against the matching tool's source
 * `inputSchema`. In `"warn"` mode, reports issues via `onError` and passes the
 * part through; in `"reject"` mode, reports issues via `onError` and returns
 * `undefined` so the handler drops the invalid call before execution.
 *
 * @internal
 */
export function validateCoercedToolCallPart<T extends ToolCallLike>(
  part: T,
  tools: LanguageModelV4FunctionTool[],
  options: {
    mode: ToolCallValidationMode;
    onError?: (message: string, metadata?: Record<string, unknown>) => void;
  }
): T | undefined {
  if (options.mode === "off" || part.providerExecuted) {
    return part;
  }

  const tool = tools.find((candidate) => candidate.name === part.toolName);
  if (!tool?.inputSchema) {
    return part;
  }

  let parsedArgs: unknown;
  if (typeof part.input === "string") {
    try {
      parsedArgs = JSON.parse(part.input);
    } catch {
      options.onError?.(
        `Tool call "${part.toolName}" has malformed JSON arguments.`,
        {
          toolName: part.toolName,
          toolCallId: part.toolCallId,
          validationMode: options.mode,
          issues: [
            {
              path: "$",
              code: "INVALID_JSON",
              message: "Tool call input is not valid JSON.",
              retryable: true,
            },
          ],
        }
      );
      return options.mode === "reject" ? undefined : part;
    }
  } else {
    parsedArgs = part.input;
  }

  const validation = validateToolCallArguments(parsedArgs, tool.inputSchema);
  if (validation.valid) {
    return part;
  }

  options.onError?.(
    `Tool call "${part.toolName}" failed source schema validation (${validation.issues.length} issue${validation.issues.length === 1 ? "" : "s"}).`,
    {
      toolName: part.toolName,
      toolCallId: part.toolCallId,
      validationMode: options.mode,
      issues: validation.issues,
    }
  );
  return options.mode === "reject" ? undefined : part;
}
