import type { LanguageModelV4ToolCall } from "@ai-sdk/provider";
import { decodeIfFullyXmlEscaped } from "../../../shared/xml-escape";

function parseToolCallInput(input: unknown): unknown {
  if (typeof input !== "string") {
    return input;
  }
  try {
    const parsed: unknown = JSON.parse(input);
    return parsed;
  } catch {
    return {};
  }
}

/**
 * A string is written as is, like the GLM chat template writes it, unless
 * the parser would take it for XML-escaped text and decode it (the literal
 * `Tom &amp; Jerry`). Such a string has an `&` and every `&` starts an
 * entity, so writing each `&` as `&amp;` gives text the parser decodes back
 * to exactly that string.
 */
function formatStringArgumentValue(value: string): string {
  return decodeIfFullyXmlEscaped(value) === value
    ? value
    : value.replaceAll("&", "&amp;");
}

function formatArgumentValue(value: unknown): string {
  if (typeof value === "string") {
    return formatStringArgumentValue(value);
  }
  const serialized = JSON.stringify(value);
  return serialized === undefined ? "null" : serialized;
}

export function formatGlm5ToolCall(toolCall: LanguageModelV4ToolCall): string {
  const parsed = parseToolCallInput(toolCall.input);
  let output = `<tool_call>${toolCall.toolName}`;
  if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
    for (const [key, value] of Object.entries(parsed)) {
      output += `<arg_key>${key}</arg_key><arg_value>${formatArgumentValue(value)}</arg_value>`;
    }
  }
  return `${output}</tool_call>`;
}
