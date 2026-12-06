import type { LanguageModelV4FunctionTool } from "@ai-sdk/provider";
import { unescapeXml } from "../../../shared/xml-escape";
import { toolCallTextHasPrototypeSensitiveKey } from "../security/prototype-sensitive-keys";
import type { DroppedSensitiveSpan } from "./recovery-types";

export const RECOVERABLE_QWEN_CALL_TAGS = [
  "call",
  "function",
  "tool",
  "invoke",
] as const;

const QWEN_CALL_TAGS_PATTERN = RECOVERABLE_QWEN_CALL_TAGS.join("|");
export const QWEN_CALL_BLOCK_OPEN_REGEX = new RegExp(
  `<\\s*(${QWEN_CALL_TAGS_PATTERN})\\b[^>]*>`,
  "gi"
);
const QWEN_NAME_CHILD_REGEX =
  /<\s*(?:name|tool_name)\b[^>]*>([\s\S]*?)<\s*\/\s*(?:name|tool_name)\s*>/i;
const SELF_CLOSING_TAG_REGEX = /\/\s*>$/;
const QWEN_TAG_SHORTHAND_VALUE_REGEX =
  /^<\s*[A-Za-z_][\w.-]*\b\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>/<]+))/i;
const QWEN_NAME_ATTR_REGEX = /\bname\s*=\s*(?:"([^"]*)"|'([^']*)')/i;

export function isSelfClosingTag(openTag: string): boolean {
  return SELF_CLOSING_TAG_REGEX.test(openTag);
}

function readQwenTagValue(openTag: string): string | null {
  const shorthand = QWEN_TAG_SHORTHAND_VALUE_REGEX.exec(openTag);
  const value = shorthand?.[1] ?? shorthand?.[2] ?? shorthand?.[3];
  if (value != null) {
    return unescapeXml(value);
  }

  const nameAttr = QWEN_NAME_ATTR_REGEX.exec(openTag);
  return nameAttr ? unescapeXml(nameAttr[1] ?? nameAttr[2] ?? "") : null;
}

export function readQwenCallToolName(
  openTag: string,
  body: string
): string | null {
  const tagValue = readQwenTagValue(openTag);
  if (tagValue?.trim()) {
    return tagValue.trim();
  }

  const nameChild = QWEN_NAME_CHILD_REGEX.exec(body);
  const childValue = nameChild?.[1];
  return childValue?.trim() ? unescapeXml(childValue).trim() : null;
}

export function findQwenCallCloseTag(
  text: string,
  startIndex: number,
  tagName: string,
  beforeIndex: number
): { start: number; end: number } | null {
  const body = text.slice(startIndex, beforeIndex);
  const tagRegex = new RegExp(
    `<\\s*(\\/?)\\s*(parameter|param|argument|arg)\\b[^>]*>|<\\s*\\/\\s*${tagName}\\b[^>]*>`,
    "gi"
  );
  let parameterDepth = 0;
  let fallbackClose: { start: number; end: number } | null = null;
  let match = tagRegex.exec(body);
  while (match) {
    const tag = match[0] ?? "";
    const [, , parameterTagName] = match;
    if (parameterTagName) {
      const isClosingTag = (match[1] ?? "").length > 0;
      if (isClosingTag) {
        parameterDepth = Math.max(0, parameterDepth - 1);
      } else if (!isSelfClosingTag(tag)) {
        parameterDepth += 1;
      }
      match = tagRegex.exec(body);
      continue;
    }

    const start = startIndex + match.index;
    const close = { start, end: start + tag.length };
    if (parameterDepth === 0) {
      return close;
    }
    fallbackClose ??= close;
    match = tagRegex.exec(body);
  }
  return fallbackClose;
}

export function extractSensitiveFunctionBlockDropSpans(
  text: string,
  tools: LanguageModelV4FunctionTool[]
): DroppedSensitiveSpan[] {
  if (!toolCallTextHasPrototypeSensitiveKey(text)) {
    return [];
  }

  const spans: DroppedSensitiveSpan[] = [];
  const opens = [...text.matchAll(QWEN_CALL_BLOCK_OPEN_REGEX)];

  for (let index = 0; index < opens.length; index += 1) {
    const open = opens[index];
    const tagName = (open[1] ?? "").toLowerCase();
    const openTag = open[0] ?? "";
    const bodyStart = open.index + open[0].length;
    const nextOpenIndex = opens[index + 1]?.index ?? text.length;
    const selfClosing = isSelfClosingTag(openTag);
    const close = selfClosing
      ? null
      : findQwenCallCloseTag(text, bodyStart, tagName, nextOpenIndex);
    const bodyEnd = close?.start ?? nextOpenIndex;
    const body = selfClosing ? "" : text.slice(bodyStart, bodyEnd);
    const toolName = readQwenCallToolName(openTag, body);
    if (!(toolName && tools.some((tool) => tool.name === toolName))) {
      continue;
    }

    const endIndex = selfClosing
      ? open.index + openTag.length
      : (close?.end ?? nextOpenIndex);
    const rawBlock = text.slice(open.index, endIndex);
    if (toolCallTextHasPrototypeSensitiveKey(rawBlock)) {
      spans.push({
        startIndex: open.index,
        endIndex,
        dropReason: "prototype-sensitive-tool-candidate",
      });
    }
  }

  return spans;
}
