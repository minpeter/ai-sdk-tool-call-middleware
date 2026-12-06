import type { LanguageModelV4FunctionTool } from "@ai-sdk/provider";
import { morphFormatToolResponseAsXml } from "../core/prompts/morph-xml-prompt";
import {
  renderInputExamplesSection,
  safeStringifyInputExample,
} from "../core/prompts/shared/input-examples";
import {
  isValidXmlTagName,
  toSafeXmlTagName,
} from "../core/prompts/shared/xml-tag-name";
import { createToolMiddleware, morphXmlProtocol } from "../index";
import { formatMorphXmlToolCall } from "../rxml/builders/format-tool-call";
import { escapeXmlMinimalText } from "../shared/xml-escape";

function hasInvalidXmlKeys(value: unknown): boolean {
  if (Array.isArray(value)) {
    return value.some((entry) => hasInvalidXmlKeys(entry));
  }

  if (value && typeof value === "object") {
    return Object.entries(value as Record<string, unknown>).some(
      ([key, nested]) => !isValidXmlTagName(key) || hasInvalidXmlKeys(nested)
    );
  }

  return false;
}

export const sijawaraDetailedXmlToolMiddleware = createToolMiddleware({
  protocol: morphXmlProtocol,
  historyStrategy: {
    mode: "converted-text",
    toolResponsePromptTemplate: morphFormatToolResponseAsXml,
  },
  promptStrategy: {
    mode: "text",
    template(tools: LanguageModelV4FunctionTool[]) {
      const toolsJson = JSON.stringify(tools);
      const basePrompt = `You have access to callable functions (tools).
    Tool list/context:
    ${toolsJson}

    ===============================
    TOOL CALLING FORMAT
    ===============================
    - Use the XML-like format for tool calls, using the actual function name as the outer XML tag and each actual parameter name as a child XML tag (never emit literal <tool_name> or <parameter_name> tags). For example:
      <get_weather>
        <location>San Francisco</location>
      </get_weather>

    ===============================
    ARRAY PARAMETERS
    ===============================
    - For array/multiple values, wrap each value in an <item> element
      inside the parameter.
    - Example:
      <send_messages>
        <recipients>
          <item>alice@example.com</item>
          <item>bob@example.com</item>
        </recipients>
        <message>Hello!</message>
      </send_messages>

    ===============================
    SINGLE VALUE PARAMETERS
    ===============================
    - For single values, use one parameter block.
    - Example:
      <get_weather>
        <location>San Francisco</location>
      </get_weather>

    ===============================
    GENERAL RULES
    ===============================
    - First line: the actual function name as an XML tag (e.g. <get_weather>), not literal <tool_name>.
    - Parameters: each parameter's actual name as a child XML tag with its value inside.
    - Write each value directly between its tags, with no padding: everything
      between the tags, including spaces and line breaks, is part of the value.
    - Include all required parameters. For nullable parameters, write literal null rather than leaving the tag empty. If info is missing, ask the user.
    - Do NOT use JSON—use only the specified XML-like format for tool calls.
    - If no call is needed, reply without a tool call.`;

      const inputExamplesText = renderSijawaraInputExamples(tools);
      if (inputExamplesText.length === 0) {
        return basePrompt;
      }

      return `${basePrompt}\n\n${inputExamplesText}`;
    },
  },
});

export const sijawaraConciseXmlToolMiddleware = createToolMiddleware({
  protocol: morphXmlProtocol,
  historyStrategy: {
    mode: "converted-text",
    toolResponsePromptTemplate: morphFormatToolResponseAsXml,
  },
  promptStrategy: {
    mode: "text",
    template(tools: LanguageModelV4FunctionTool[]) {
      const toolsJson = JSON.stringify(tools);
      const basePrompt = `You have access to callable functions (tools).
    Tool list/context:
    ${toolsJson}

    STRICT CALLING RULES:
    - Use the XML-like format for tool calls, using the actual function name as the outer XML tag and each actual parameter name as a child XML tag (never emit literal <tool_name> or <parameter_name> tags).
    - First line: the tool (function) name in angle brackets.
    - Parameters: each in their own angle brackets with name and value.
    - Write each value directly between its tags, with no padding: everything
      between the tags, including spaces and line breaks, is part of the value.
    - Include all required parameters. For nullable parameters, write literal null rather than leaving the tag empty. If info is missing, ask the user.
    - Do NOT use JSON. Use only the specified XML-like format.
    - If no call is needed, reply without a tool call.

    Example:
    <get_weather>
      <location>San Francisco</location>
    </get_weather>`;

      const inputExamplesText = renderSijawaraInputExamples(tools);
      if (inputExamplesText.length === 0) {
        return basePrompt;
      }

      return `${basePrompt}\n\n${inputExamplesText}`;
    },
  },
});

function renderSijawaraInputExamples(
  tools: LanguageModelV4FunctionTool[]
): string {
  return renderInputExamplesSection({
    tools,
    renderExample: renderSijawaraInputExample,
  });
}

function renderSijawaraInputExample(toolName: string, input: unknown): string {
  const safeToolName = toSafeXmlTagName(toolName);

  if (hasInvalidXmlKeys(input)) {
    const fallbackContent = safeStringifyInputExample(input);
    const escapedFallback = escapeXmlMinimalText(fallbackContent);
    return `<${safeToolName}>${escapedFallback}</${safeToolName}>`;
  }

  try {
    // Same rendering as history: values raw, the way the parser reads them.
    return formatMorphXmlToolCall(safeToolName, input);
  } catch (error) {
    const fallbackContent = safeStringifyInputExample(input, error);
    const escapedFallback = escapeXmlMinimalText(fallbackContent);
    return `<${safeToolName}>${escapedFallback}</${safeToolName}>`;
  }
}
