import type { LanguageModelV4FunctionTool } from "@ai-sdk/provider";
import type { ToolResultPart } from "@ai-sdk/provider-utils";
import { resolveSchemaRef } from "../../schema-coerce";
import { canonicalJsonStringify } from "../../shared/canonical-json";
import { formatToolResponseWithMedia } from "../utils/history/tool-response-with-media";
import type { ToolResponseMediaStrategy } from "../utils/history/tool-result-normalizer";
import type { ToolResponsePromptTemplateResult } from "../utils/history/tool-result-user-content";
import {
  sanitizeSchemaMetadataStrings,
  stripControlAndBidiSequences,
} from "../utils/security/untrusted-tool-metadata";
import {
  renderInputExamplesSection,
  stringifyInputExampleAsJsonLiteral,
} from "./shared/input-examples";

interface HermesToolResponseFormatterOptions {
  mediaStrategy?: ToolResponseMediaStrategy;
}

function formatToolResponseAsHermesWithOptions(
  toolResult: ToolResultPart,
  options?: HermesToolResponseFormatterOptions
): ToolResponsePromptTemplateResult {
  return formatToolResponseWithMedia({
    toolResult,
    mediaStrategy: options?.mediaStrategy,
    wrapContent: (content) =>
      `<tool_response>${JSON.stringify({
        name: toolResult.toolName,
        content,
      })}</tool_response>`,
  });
}

export function createHermesToolResponseFormatter(
  options?: HermesToolResponseFormatterOptions
): (toolResult: ToolResultPart) => ToolResponsePromptTemplateResult {
  return (toolResult) =>
    formatToolResponseAsHermesWithOptions(toolResult, options);
}

export function formatToolResponseAsHermes(
  toolResult: ToolResultPart
): ToolResponsePromptTemplateResult {
  return formatToolResponseAsHermesWithOptions(toolResult);
}

// Maps JSON Schema type to Python type string (matches vLLM json_to_python_type macro)
export function jsonSchemaToPythonType(
  schema: Record<string, unknown>,
  rootSchema?: Record<string, unknown>,
  seen: Set<object> = new Set()
): string {
  const resolved =
    rootSchema && typeof schema.$ref === "string"
      ? resolveSchemaRef(schema, rootSchema)
      : schema;
  if (
    !resolved ||
    typeof resolved !== "object" ||
    Array.isArray(resolved) ||
    seen.has(resolved)
  ) {
    return "Any";
  }
  const target = resolved as Record<string, unknown>;
  seen.add(target);

  const { type } = target;

  if (type === "string") {
    return "str";
  }
  if (type === "number") {
    return "float";
  }
  if (type === "integer") {
    return "int";
  }
  if (type === "boolean") {
    return "bool";
  }
  if (type === "null") {
    return "None";
  }

  if (type === "array") {
    const items = target.items as Record<string, unknown> | undefined;
    if (items && typeof items === "object" && !Array.isArray(items)) {
      return `list[${jsonSchemaToPythonType(items, rootSchema, new Set(seen))}]`;
    }
    return "list[Any]";
  }

  if (type === "object") {
    const { additionalProperties } = target;
    if (
      additionalProperties &&
      typeof additionalProperties === "object" &&
      !Array.isArray(additionalProperties)
    ) {
      return `dict[str, ${jsonSchemaToPythonType(
        additionalProperties as Record<string, unknown>,
        rootSchema,
        new Set(seen)
      )}]`;
    }
    return "dict";
  }

  if (Array.isArray(type)) {
    return `Union[${type.map((t: string) => jsonSchemaToPythonType({ type: t }, rootSchema, new Set(seen))).join(",")}]`;
  }

  return "Any";
}

export function renderToolDefinition(
  tool: LanguageModelV4FunctionTool
): string {
  const rawSchema = tool.inputSchema as Record<string, unknown>;
  const schema = sanitizeSchemaMetadataStrings(rawSchema);
  const properties = schema.properties as
    | Record<string, Record<string, unknown>>
    | undefined;

  const paramSignature = properties
    ? Object.entries(properties)
        .map(
          ([name, field]) =>
            `${stripControlAndBidiSequences(name)}: ${jsonSchemaToPythonType(field, schema)}`
        )
        .join(", ")
    : "";

  const desc = stripControlAndBidiSequences(tool.description ?? "");
  const safeName = stripControlAndBidiSequences(tool.name);
  let description = `${safeName}(${paramSignature}) - ${desc}\n\n`;

  if (properties && Object.keys(properties).length > 0) {
    description += "    Args:\n";
    for (const [paramName, paramFields] of Object.entries(properties)) {
      const paramDesc = stripControlAndBidiSequences(
        (paramFields.description as string | undefined) ?? ""
      );
      description += `        ${stripControlAndBidiSequences(paramName)}(${jsonSchemaToPythonType(paramFields, schema)}): ${paramDesc.trim()}\n`;
    }
  }

  const parametersJson = canonicalJsonStringify(schema, {
    neutralizeTagBreakout: true,
  });
  const descJson = canonicalJsonStringify(description, {
    neutralizeTagBreakout: true,
  });
  const nameJson = canonicalJsonStringify(safeName, {
    neutralizeTagBreakout: true,
  });

  return `{"type": "function", "function": {"name": ${nameJson}, "description": ${descJson}, "parameters": ${parametersJson}}}`;
}

export function hermesSystemPromptTemplate(
  tools: LanguageModelV4FunctionTool[]
): string {
  const toolsRendered = tools.map(renderToolDefinition).join("\n");
  const basePrompt = `You are a function calling AI model. You are provided with function signatures within <tools></tools> XML tags. You may call one or more functions to assist with the user query. Don't make assumptions about what values to plug into functions. Here are the available tools: <tools> ${toolsRendered} </tools>
Use the following pydantic model json schema for each tool call you will make: {"properties": {"name": {"title": "Name", "type": "string"}, "arguments": {"title": "Arguments", "type": "object"}}, "required": ["name", "arguments"], "title": "FunctionCall", "type": "object"}
For each function call return a json object with function name and arguments within <tool_call></tool_call> XML tags as follows:
<tool_call>
{"name": "<function-name>", "arguments": <args-dict>}
</tool_call>`;

  const inputExamplesText = renderInputExamplesSection({
    tools,
    renderExample: renderHermesInputExample,
  });

  if (inputExamplesText.length === 0) {
    return basePrompt;
  }

  return `${basePrompt}\n\n${inputExamplesText}`;
}

function renderHermesInputExample(toolName: string, input: unknown): string {
  const argumentsLiteral = stringifyInputExampleAsJsonLiteral(input);
  const nameLiteral = JSON.stringify(toolName);
  return `<tool_call>\n{"name":${nameLiteral},"arguments":${argumentsLiteral}}\n</tool_call>`;
}
