import type { JSONValue, LanguageModelV4FunctionTool } from "@ai-sdk/provider";
import type { ToolResultPart } from "@ai-sdk/provider-utils";
import {
  canonicalJsonStringify,
  compareCodePoints,
} from "../../shared/canonical-json";
import {
  escapeXmlMinimalAttr,
  escapeXmlMinimalText,
} from "../../shared/xml-escape";
import { renderQwen3CoderToolCall } from "../utils/codecs/qwen3coder-call-markup";
import { formatToolResponseWithMedia } from "../utils/history/tool-response-with-media";
import type { ToolResponseMediaStrategy } from "../utils/history/tool-result-normalizer";
import type { ToolResponsePromptTemplateResult } from "../utils/history/tool-result-user-content";
import { stripControlAndBidiSequences } from "../utils/security/untrusted-tool-metadata";
import {
  renderInputExamplesSection,
  safeStringifyInputExample,
} from "./shared/input-examples";

const QWEN3CODER_TOOL_HEADER =
  "# Tools\n\nYou have access to the following functions:\n\n";

const QWEN3CODER_TOOL_CALL_INSTRUCTIONS =
  "\n\nIf you choose to call a function ONLY reply in the following format with NO suffix:\n\n<tool_call>\n<function=example_function_name>\n<parameter=example_parameter_1>\nvalue_1\n</parameter>\n<parameter=example_parameter_2>\nThis is the value for the second parameter\nthat can span\nmultiple lines\n</parameter>\n</function>\n</tool_call>\n\n<IMPORTANT>\nReminder:\n- Function calls MUST follow the specified format: an inner <function=...></function> block must be nested within <tool_call></tool_call> XML tags\n- Required parameters MUST be specified\n- You may provide optional reasoning for your function call in natural language BEFORE the function call, but NOT after\n- If there is no function call available, answer the question like normal with your current knowledge and do not tell the user about function calls\n</IMPORTANT>";

type Mapping = Record<string, unknown>;

interface Qwen3CoderToolShape extends Mapping {
  description?: unknown;
  name?: unknown;
  parameters?: unknown;
}

const XML_PROMPT_TAG_NAME_RE = /^[A-Za-z_][A-Za-z0-9_.-]*$/;

function isMapping(value: unknown): value is Mapping {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isSequence(value: unknown): value is unknown[] {
  return Array.isArray(value);
}

function toJinjaString(value: unknown): string {
  if (value === undefined) {
    return "";
  }
  if (value === null) {
    return "None";
  }
  if (typeof value === "boolean") {
    return value ? "True" : "False";
  }
  return String(value);
}

function toJinjaTrimmedString(value: unknown): string {
  return toJinjaString(value).trim();
}

function toEscapedXmlText(value: unknown): string {
  return escapeXmlMinimalText(
    stripControlAndBidiSequences(toJinjaString(value))
  );
}

function toEscapedTrimmedXmlText(value: unknown): string {
  return escapeXmlMinimalText(
    stripControlAndBidiSequences(toJinjaTrimmedString(value))
  );
}

function renderXmlPromptField(key: string, escapedValue: string): string {
  if (XML_PROMPT_TAG_NAME_RE.test(key)) {
    return `\n<${key}>${escapedValue}</${key}>`;
  }

  return `\n<property name="${escapeXmlMinimalAttr(
    key,
    '"'
  )}">${escapedValue}</property>`;
}

function renderExtraKeys(
  jsonDict: unknown,
  handledKeys: readonly string[]
): string {
  if (!isMapping(jsonDict)) {
    return "";
  }

  const handled = new Set(handledKeys);
  const extraKeys = Object.keys(jsonDict)
    .filter((key) => !handled.has(key))
    .sort((a, b) => {
      if (a === "required" && b !== "required") {
        return -1;
      }
      if (b === "required" && a !== "required") {
        return 1;
      }
      return compareCodePoints(a, b);
    });
  let out = "";

  for (const jsonKey of extraKeys) {
    const jsonValue = jsonDict[jsonKey];
    const renderedValue =
      isMapping(jsonValue) || isSequence(jsonValue)
        ? canonicalJsonStringify(jsonValue)
        : stripControlAndBidiSequences(toJinjaString(jsonValue));
    out += renderXmlPromptField(jsonKey, escapeXmlMinimalText(renderedValue));
  }

  return out;
}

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

function normalizeTool(
  rawTool: LanguageModelV4FunctionTool
): Qwen3CoderToolShape {
  return {
    name: rawTool.name,
    description: rawTool.description,
    parameters: normalizeInputSchema(rawTool.inputSchema),
  };
}

function renderParameter(paramName: string, paramFieldsRaw: unknown): string {
  const paramFields = isMapping(paramFieldsRaw)
    ? (paramFieldsRaw as Mapping)
    : undefined;

  let out = "\n<parameter>";
  out += `\n<name>${toEscapedXmlText(paramName)}</name>`;

  if (paramFields?.type !== undefined) {
    out += `\n<type>${toEscapedXmlText(paramFields.type)}</type>`;
  }

  if (paramFields?.description !== undefined) {
    out += `\n<description>${toEscapedTrimmedXmlText(paramFields.description)}</description>`;
  }

  out += renderExtraKeys(paramFieldsRaw, ["name", "type", "description"]);
  out += "\n</parameter>";
  return out;
}

function renderTool(tool: Qwen3CoderToolShape): string {
  let out = `\n<function>\n<name>${toEscapedXmlText(tool.name)}</name>`;

  if (tool.description !== undefined) {
    out += `\n<description>${toEscapedTrimmedXmlText(tool.description)}</description>`;
  }

  out += "\n<parameters>";

  const { parameters } = tool;
  if (isMapping(parameters) && isMapping((parameters as Mapping).properties)) {
    for (const [paramName, paramFieldsRaw] of Object.entries(
      (parameters as Mapping).properties as Mapping
    )) {
      out += renderParameter(paramName, paramFieldsRaw);
    }
  }

  out += renderExtraKeys(parameters, ["type", "properties"]);
  out += "\n</parameters>";
  out += renderExtraKeys(tool, ["type", "name", "description", "parameters"]);
  out += "\n</function>";
  return out;
}

export function qwen3coderSystemPromptTemplate(
  tools: LanguageModelV4FunctionTool[]
): string {
  if (!tools.length) {
    return "";
  }

  let out = `${QWEN3CODER_TOOL_HEADER}<tools>`;
  for (const tool of tools) {
    out += renderTool(normalizeTool(tool));
  }
  out += "\n</tools>";
  out += QWEN3CODER_TOOL_CALL_INSTRUCTIONS;

  const inputExamplesText = renderInputExamplesSection({
    tools,
    renderExample: renderQwen3CoderInputExample,
  });

  if (inputExamplesText.length > 0) {
    out += `\n\n${inputExamplesText}`;
  }

  return out;
}

function renderQwen3CoderInputExample(
  toolName: string,
  input: unknown
): string {
  return renderQwen3CoderToolCall(
    toolName,
    toQwen3CoderExampleParameters(input)
  );
}

/**
 * Example values are written raw, the way the model should write them:
 * strings as-is, other values as JSON. The parser decodes a value only when
 * it looks XML-escaped as a whole, so such a value is shown in CDATA (see
 * renderQwen3CoderParamValueText).
 */
function toQwen3CoderExampleParameters(input: unknown): [string, string][] {
  if (isMapping(input)) {
    const entries = Object.entries(input).map(
      ([key, value]): [string, string] => [key, toExampleValueText(value)]
    );
    if (entries.length > 0) {
      return entries;
    }
  }
  return [["input", toExampleValueText(input)]];
}

function toExampleValueText(value: unknown): string {
  return typeof value === "string" ? value : safeStringifyInputExample(value);
}

interface Qwen3CoderToolResponseFormatterOptions {
  mediaStrategy?: ToolResponseMediaStrategy;
}

function stringifyToolResponseContent(value: JSONValue): string {
  if (typeof value === "string") {
    return value;
  }

  return JSON.stringify(value);
}

function formatToolResponseAsQwen3CoderXmlWithOptions(
  toolResult: ToolResultPart,
  options?: Qwen3CoderToolResponseFormatterOptions
): ToolResponsePromptTemplateResult {
  return formatToolResponseWithMedia({
    toolResult,
    mediaStrategy: options?.mediaStrategy,
    wrapContent: (content) =>
      `<tool_response>\n${stringifyToolResponseContent(content)}\n</tool_response>`,
  });
}

export function createQwen3CoderXmlToolResponseFormatter(
  options?: Qwen3CoderToolResponseFormatterOptions
): (toolResult: ToolResultPart) => ToolResponsePromptTemplateResult {
  return (toolResult) =>
    formatToolResponseAsQwen3CoderXmlWithOptions(toolResult, options);
}

export function formatToolResponseAsQwen3CoderXml(
  toolResult: ToolResultPart
): ToolResponsePromptTemplateResult {
  return formatToolResponseAsQwen3CoderXmlWithOptions(toolResult);
}
