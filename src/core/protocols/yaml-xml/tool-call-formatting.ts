import type { LanguageModelV4ToolCall } from "@ai-sdk/provider";
import YAML from "yaml";
import { escapeRegExp } from "../../../shared/regex";

const LT_REGEX = /</g;
const PLACEHOLDER_BASE = "TCM_YAML_XML_ESCAPED_";

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * History hands earlier calls' `input` over as an object, while parsed calls
 * carry a JSON string; both render the same arguments.
 */
function readToolCallArgs(input: unknown): Record<string, unknown> {
  let value = input;
  if (typeof value === "string") {
    try {
      value = JSON.parse(value);
    } catch {
      return {};
    }
  }
  return isPlainRecord(value) ? value : {};
}

/**
 * Renders a string as a YAML double-quoted scalar with every `<` escaped.
 * JSON string syntax is valid YAML double-quoted syntax, and `<` keeps
 * the tool's own tag out of the raw text, so no tag scan can end or open a
 * call inside the value.
 */
function toEscapedDoubleQuoted(value: string): string {
  return JSON.stringify(value).replace(LT_REGEX, "\\u003c");
}

/**
 * Swaps every key or string that mentions the tool's own tag for a plain
 * placeholder, so YAML.stringify lays out the document and the placeholders
 * are then replaced by escaped double-quoted scalars.
 */
function collectRiskyStrings(
  args: Record<string, unknown>,
  isRiskyValue: (value: string) => boolean,
  isRiskyKey: (key: string) => boolean,
  placeholderBase: string
): { value: Record<string, unknown>; replacements: Map<string, string> } {
  const replacements = new Map<string, string>();
  const swap = (text: string, risky: boolean): string => {
    if (!risky) {
      return text;
    }
    const placeholder = `${placeholderBase}${replacements.size}Z`;
    replacements.set(placeholder, toEscapedDoubleQuoted(text));
    return placeholder;
  };
  const visit = (value: unknown): unknown => {
    if (typeof value === "string") {
      return swap(value, isRiskyValue(value));
    }
    if (Array.isArray(value)) {
      return value.map(visit);
    }
    if (isPlainRecord(value)) {
      const out: Record<string, unknown> = {};
      for (const [key, item] of Object.entries(value)) {
        // Defined, not assigned: assigning `__proto__` would set the
        // prototype and drop the key.
        Object.defineProperty(out, swap(key, isRiskyKey(key)), {
          configurable: true,
          enumerable: true,
          value: visit(item),
          writable: true,
        });
      }
      return out;
    }
    return value;
  };
  return {
    value: visit(args) as Record<string, unknown>,
    replacements,
  };
}

function pickPlaceholderBase(args: Record<string, unknown>): string {
  const serialized = JSON.stringify(args) ?? "";
  let base = PLACEHOLDER_BASE;
  while (serialized.includes(base)) {
    base += "_";
  }
  return base;
}

/**
 * Formats a tool call as yaml-xml text that the yaml-xml parser reads back
 * as the same input: strings stay exact (markup, entities, surrounding
 * whitespace, trailing newlines), and null, empty arrays and objects, nested
 * values, numbers and booleans keep their types.
 */
export function formatYamlXmlToolCall(
  toolCall: LanguageModelV4ToolCall
): string {
  const { toolName } = toolCall;
  const args = readToolCallArgs(toolCall.input as unknown);
  const tagMention = new RegExp(`<\\s*/?\\s*${escapeRegExp(toolName)}`);
  const { value, replacements } = collectRiskyStrings(
    args,
    (text) => tagMention.test(text),
    // Any key containing `<` could appear at column 0 and match another
    // declared tool's opening or self-closing tag.
    (key) => tagMention.test(key) || key.includes("<"),
    pickPlaceholderBase(args)
  );
  let yamlContent = YAML.stringify(value, { lineWidth: 0 });
  for (const [placeholder, escaped] of replacements) {
    yamlContent = yamlContent.split(placeholder).join(escaped);
  }
  return `<${toolName}>\n${yamlContent}</${toolName}>`;
}
