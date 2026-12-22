import type { JSONValue, LanguageModelV4FunctionTool } from "@ai-sdk/provider";
import type { ToolResultPart } from "@ai-sdk/provider-utils";
import { neutralizeJsonProtocolTagBreakout } from "../../shared/canonical-json";
import { stringifyKExaone2NativeSchemaJson } from "../utils/codecs/k-exaone-2-native-json";
import { formatToolResponseWithMedia } from "../utils/history/tool-response-with-media";
import type { ToolResponseMediaStrategy } from "../utils/history/tool-result-normalizer";
import type { ToolResponsePromptTemplateResult } from "../utils/history/tool-result-user-content";
import { stripControlAndBidiSequences } from "../utils/security/untrusted-tool-metadata";

const K_EXAONE_2_TOOL_CALL_FORMAT = `# Tool Call Format
Write literal null for nullable parameters rather than leaving the tag empty.
<tool_call>
<function=example_tool_name>
<parameter=arg1>
value1
</parameter>
<parameter=arg2>
2
</parameter>
</function>
</tool_call>`;

function normalizeInputSchema(inputSchema: unknown): unknown {
  if (typeof inputSchema !== "string") {
    return inputSchema;
  }

  try {
    return JSON.parse(inputSchema) as unknown;
  } catch {
    return inputSchema;
  }
}

const K_EXAONE_TOOL_DELIMITER_ERROR =
  "K-EXAONE tool names and descriptions must not contain <tool> or </tool>.";

function containsToolDelimiter(value: string | undefined): boolean {
  return (
    value?.includes("<tool>") === true || value?.includes("</tool>") === true
  );
}

export function renderKExaoneNativeTool(
  tool: LanguageModelV4FunctionTool
): string {
  if (
    containsToolDelimiter(tool.name) ||
    containsToolDelimiter(tool.description)
  ) {
    throw new Error(K_EXAONE_TOOL_DELIMITER_ERROR);
  }
  const safeName = stripControlAndBidiSequences(tool.name);
  const safeDesc =
    tool.description === undefined
      ? undefined
      : stripControlAndBidiSequences(tool.description);
  const serializedParams = stringifyKExaone2NativeSchemaJson(
    normalizeInputSchema(tool.inputSchema)
  );
  const functionProperties = [
    `"name": ${JSON.stringify(safeName)}`,
    ...(safeDesc === undefined
      ? []
      : [`"description": ${JSON.stringify(safeDesc)}`]),
    `"parameters": ${serializedParams}`,
  ];
  const declaration = stripControlAndBidiSequences(
    neutralizeJsonProtocolTagBreakout(
      `{"type": "function", "function": {${functionProperties.join(", ")}}}`
    )
  );
  return `<tool>${declaration}</tool>`;
}

export function kExaone2SystemPromptTemplate(
  tools: LanguageModelV4FunctionTool[]
): string {
  if (tools.length === 0) {
    return "";
  }

  const declarations = tools.map(renderKExaoneNativeTool).join("\n");
  const prompt = `# Tools
The available tools are defined below in JSON format.
When calling a tool, use XML with <function=...> and one <parameter=...> block per argument.

${declarations}

${K_EXAONE_2_TOOL_CALL_FORMAT}`;
  return prompt;
}

interface KExaone2ToolResponseFormatterOptions {
  mediaStrategy?: ToolResponseMediaStrategy;
}

function stringifyToolResponseContent(value: JSONValue): string {
  return typeof value === "string" ? value : JSON.stringify(value);
}

function formatToolResponseAsKExaone2WithOptions(
  toolResult: ToolResultPart,
  options?: KExaone2ToolResponseFormatterOptions
): ToolResponsePromptTemplateResult {
  return formatToolResponseWithMedia({
    toolResult,
    mediaStrategy: options?.mediaStrategy,
    wrapContent: (content) =>
      `<tool_result>${stringifyToolResponseContent(content)}</tool_result>`,
  });
}

export function createKExaone2ToolResponseFormatter(
  options?: KExaone2ToolResponseFormatterOptions
): (toolResult: ToolResultPart) => ToolResponsePromptTemplateResult {
  return (toolResult) =>
    formatToolResponseAsKExaone2WithOptions(toolResult, options);
}

export function formatToolResponseAsKExaone2(
  toolResult: ToolResultPart
): ToolResponsePromptTemplateResult {
  return formatToolResponseAsKExaone2WithOptions(toolResult);
}
