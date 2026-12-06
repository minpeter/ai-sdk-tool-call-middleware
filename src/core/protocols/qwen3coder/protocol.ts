/**
 * Format lineage:
 * - `<function=name>` syntax: Llama 3.1 official prompt format
 *   (meta-llama/llama-models, models/llama3_1/prompt_format.md)
 * - `<parameter=key>` tags + "ONLY reply ... with NO suffix" instruction:
 *   OpenHands fn_call_converter (now: OpenHands/software-agent-sdk,
 *   openhands/sdk/llm/mixins/fn_call_converter.py)
 * - `<tool_call>` wrapper + first native chat-template adoption: Qwen3-Coder
 *   (org-wide Qwen standard since Qwen3.5)
 *
 * Named after Qwen3-Coder, matching vLLM's `qwen3_coder` tool parser name.
 * The wrapper-less OpenHands original shape is covered by `qwen3CoderProtocol`.
 */
import type { LanguageModelV4ToolCall } from "@ai-sdk/provider";
import { renderQwen3CoderToolCall } from "../../utils/codecs/qwen3coder-call-markup";
import { formatToolsWithPromptTemplate } from "../../utils/primitives/protocol-utils";
import type { TCMProtocol } from "../protocol-interface";
import { TOOL_CALL_BLOCK_RE } from "./call-syntax";
import { parseQwen3CoderGeneratedText } from "./generated-text";

import { createQwen3CoderStreamParser } from "./stream-parser";

function parseToolCallInput(input: string | null | undefined): unknown {
  if (input == null) {
    return {};
  }
  try {
    return JSON.parse(input);
  } catch {
    return input;
  }
}

/**
 * Serializes one argument value for converted-text history so the parser
 * reads it back as the same input (with schema coercion for non-strings):
 * strings raw, arrays and objects as JSON, null as `null`, booleans as the
 * native template's `True`/`False`.
 */
function toQwen3CoderParamText(value: unknown): string {
  if (typeof value === "string") {
    return value;
  }
  if (value === null) {
    return "null";
  }
  if (typeof value === "boolean") {
    return value ? "True" : "False";
  }
  if (value === undefined) {
    return "";
  }
  if (typeof value === "object") {
    return JSON.stringify(value);
  }
  return String(value);
}

function toQwen3CoderParameters(args: unknown): [string, string][] {
  if (args && typeof args === "object" && !Array.isArray(args)) {
    return Object.entries(args).map(([key, value]) => [
      key,
      toQwen3CoderParamText(value),
    ]);
  }
  if (args !== undefined && args !== null && args !== "") {
    return [["input", toQwen3CoderParamText(args)]];
  }
  return [];
}

export const qwen3CoderProtocol = (): TCMProtocol => ({
  formatTools({ tools, toolSystemPromptTemplate }) {
    return formatToolsWithPromptTemplate({ tools, toolSystemPromptTemplate });
  },

  formatToolCall(toolCall: LanguageModelV4ToolCall): string {
    return renderQwen3CoderToolCall(
      toolCall.toolName,
      toQwen3CoderParameters(parseToolCallInput(toolCall.input))
    );
  },

  parseGeneratedText(params) {
    return parseQwen3CoderGeneratedText(params);
  },

  extractToolCallSegments({ text }) {
    return Array.from(text.matchAll(TOOL_CALL_BLOCK_RE))
      .map((m) => m[0])
      .filter((s): s is string => Boolean(s));
  },

  createStreamParser(params) {
    return createQwen3CoderStreamParser(params);
  },
});
