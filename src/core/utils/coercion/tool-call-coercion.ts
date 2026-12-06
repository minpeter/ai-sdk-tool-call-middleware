import type {
  LanguageModelV4Content,
  LanguageModelV4FunctionTool,
  LanguageModelV4StreamPart,
} from "@ai-sdk/provider";
import { coerceBySchema, schemaAllowsNull } from "../../../schema-coerce";
import { toolCallInputHasPrototypeSensitiveKey } from "../security/prototype-sensitive-keys";
import { toolCallInputHasSchemaAwarePrototypeSensitiveValue as inputHasSchemaAwarePrototypeSensitiveValue } from "./tool-call-schema-aware-prototype";
import { sanitizeToolCallArgsBySchema } from "./tool-call-schema-sanitization";

type ToolCallLike = Extract<
  LanguageModelV4Content | LanguageModelV4StreamPart,
  { type: "tool-call" }
>;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function toolCallInputHasSchemaAwarePrototypeSensitiveValue(
  value: unknown,
  schema: unknown
): boolean {
  return inputHasSchemaAwarePrototypeSensitiveValue(value, schema);
}

function stringifyToolArgs(value: unknown): string | undefined {
  try {
    return JSON.stringify(value);
  } catch (error) {
    if (error instanceof TypeError) {
      return;
    }
    throw error;
  }
}

export function coerceToolCallInput(
  toolName: string,
  input: unknown,
  tools: LanguageModelV4FunctionTool[]
): string | undefined {
  let args: unknown = {};
  if (typeof input === "string") {
    try {
      args = JSON.parse(input);
    } catch {
      return;
    }
  } else if (input === null) {
    args = null;
  } else if (input && typeof input === "object") {
    args = input;
  } else {
    return;
  }

  const schema = tools.find((t) => t.name === toolName)?.inputSchema;
  if (args === null) {
    return schemaAllowsNull(schema) ? "null" : undefined;
  }
  if (toolCallInputHasSchemaAwarePrototypeSensitiveValue(args, schema)) {
    return;
  }
  const coerced = coerceBySchema(args, schema);
  if (coerced === null) {
    return schemaAllowsNull(schema) ? "null" : undefined;
  }
  const sanitized = sanitizeToolCallArgsBySchema(coerced ?? {}, schema);
  if (toolCallInputHasSchemaAwarePrototypeSensitiveValue(sanitized, schema)) {
    return;
  }
  return stringifyToolArgs(sanitized);
}

export function coerceToolCallPart<T extends ToolCallLike>(
  part: T,
  tools: LanguageModelV4FunctionTool[]
): T {
  const inputHasSensitiveStructuredText = toolCallInputHasPrototypeSensitiveKey(
    part.input
  );
  const coercedInput = coerceToolCallInput(part.toolName, part.input, tools);
  if (coercedInput === undefined) {
    if (inputHasSensitiveStructuredText) {
      return {
        ...part,
        input: "{}",
      };
    }
    if (isRecord(part.input)) {
      return {
        ...part,
        input: "{}",
      };
    }
    return part;
  }

  return {
    ...part,
    input: coercedInput,
  };
}
