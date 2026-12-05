import {
  NAME_CHAR_RE,
  WHITESPACE_REGEX,
} from "../../utils/primitives/regex-constants";
import { findNextToolTag } from "../../utils/xml/xml-tool-tag-scanner";

export interface ToolCallMatch {
  content: string;
  endIndex: number;
  startIndex: number;
  toolName: string;
}

// biome-ignore lint/complexity/noExcessiveCognitiveComplexity: XML tag parsing with nested tag tracking inherently requires complex state management
function findClosingTagEnd(
  text: string,
  contentStart: number,
  toolName: string
): number {
  let pos = contentStart;
  let depth = 1;
  // `>` positions only move forward, so one lookup serves every `<` before it.
  // Reusing it keeps the scan linear even for long runs of bare `<`.
  let gtFrom = -1;
  let gtAt = -1;
  const nextGt = (from: number) => {
    if (gtFrom !== -1 && from >= gtFrom && (gtAt === -1 || gtAt >= from)) {
      return gtAt;
    }
    gtFrom = from;
    gtAt = text.indexOf(">", from);
    return gtAt;
  };

  while (pos < text.length) {
    const ltIdx = text.indexOf("<", pos);
    if (ltIdx === -1) {
      break;
    }
    const gtIdx = nextGt(ltIdx);
    if (gtIdx === -1) {
      break;
    }
    // A `<` with another `<` before its `>` is not markup (`a < b`, `"</"`,
    // `<?php` without `?>`). Jumping to that `>` could land inside our own
    // `</toolName>` and skip it, so continue at the next `<` instead.
    const nextLt = text.indexOf("<", ltIdx + 1);
    if (nextLt !== -1 && nextLt < gtIdx) {
      pos = nextLt;
      continue;
    }

    const next = text[ltIdx + 1];
    if (next === "/") {
      let p = ltIdx + 2;
      while (p < gtIdx && WHITESPACE_REGEX.test(text[p])) {
        p += 1;
      }
      const nameStart = p;
      while (p < gtIdx && NAME_CHAR_RE.test(text.charAt(p))) {
        p += 1;
      }
      if (text.slice(nameStart, p) === toolName) {
        depth -= 1;
        if (depth === 0) {
          return gtIdx + 1;
        }
      }
      pos = gtIdx + 1;
    } else if (next === "!" || next === "?") {
      pos = gtIdx + 1;
    } else {
      // A start tag has its name right after `<`; `x < weather and y > 3` is
      // a comparison, not a nested <weather>.
      const nameStart = ltIdx + 1;
      let p = nameStart;
      while (p < gtIdx && NAME_CHAR_RE.test(text.charAt(p))) {
        p += 1;
      }
      const name = text.slice(nameStart, p);
      if (name === "") {
        pos = ltIdx + 1;
        continue;
      }

      let r = gtIdx - 1;
      while (r >= nameStart && WHITESPACE_REGEX.test(text[r])) {
        r -= 1;
      }
      const selfClosing = text[r] === "/";

      if (name === toolName && !selfClosing) {
        depth += 1;
      }
      pos = gtIdx + 1;
    }
  }

  return -1;
}

function collectToolCallsForName(
  text: string,
  toolName: string
): ToolCallMatch[] {
  const toolCalls: ToolCallMatch[] = [];
  let searchIndex = 0;
  const startTag = `<${toolName}>`;

  while (searchIndex < text.length) {
    const match = findNextToolTag(text, searchIndex, toolName);
    if (match === null) {
      break;
    }

    const { tagStart, isSelfClosing } = match;

    if (isSelfClosing) {
      const endIndex = tagStart + match.tagLength;
      toolCalls.push({
        toolName,
        startIndex: tagStart,
        endIndex,
        content: "",
      });
      searchIndex = endIndex;
      continue;
    }

    const contentStart = tagStart + startTag.length;
    const fullTagEnd = findClosingTagEnd(text, contentStart, toolName);
    if (fullTagEnd !== -1 && fullTagEnd > contentStart) {
      const endTag = `</${toolName}>`;
      const endTagStart = fullTagEnd - endTag.length;
      const content = text.slice(contentStart, endTagStart);
      toolCalls.push({
        toolName,
        startIndex: tagStart,
        endIndex: fullTagEnd,
        content,
      });
      searchIndex = fullTagEnd;
    } else {
      searchIndex = contentStart;
    }
  }

  return toolCalls;
}

export function findToolCalls(
  text: string,
  toolNames: string[]
): ToolCallMatch[] {
  const toolCalls = toolNames.flatMap((toolName) =>
    collectToolCallsForName(text, toolName)
  );
  return toolCalls.sort((a, b) => a.startIndex - b.startIndex);
}

export function stripTrailingPartialCloseTag(
  content: string,
  toolName: string
): string {
  const closeTag = `</${toolName}>`;
  const lastLineBreakIndex = Math.max(
    content.lastIndexOf("\n"),
    content.lastIndexOf("\r")
  );
  const lineStartIndex = lastLineBreakIndex === -1 ? 0 : lastLineBreakIndex + 1;
  const trailingLine = content.slice(lineStartIndex);
  const trimmedTrailingLine = trailingLine.trim();

  if (
    trimmedTrailingLine.length === 0 ||
    !trimmedTrailingLine.startsWith("</") ||
    trimmedTrailingLine === closeTag ||
    !closeTag.startsWith(trimmedTrailingLine)
  ) {
    return content;
  }

  const leadingWhitespaceLength =
    trailingLine.length - trailingLine.trimStart().length;
  const preservedLeadingWhitespace = trailingLine.slice(
    0,
    leadingWhitespaceLength
  );
  const contentWithoutPartial = `${content.slice(
    0,
    lineStartIndex
  )}${preservedLeadingWhitespace}`;

  return contentWithoutPartial.trimEnd();
}
