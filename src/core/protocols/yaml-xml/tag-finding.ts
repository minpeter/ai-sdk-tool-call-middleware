import { findSelfClosingTag } from "../../utils/xml/xml-tool-tag-scanner";
import { YamlBodyScanner } from "./body-scanner";
import { matchSelfClosingToolTag } from "./body-tags";

export interface ToolCallMatch {
  /**
   * For an unclosed call: whether only its closing tag is missing (see
   * `YamlBodyScanner`). Closed calls are always complete.
   */
  complete: boolean;
  content: string;
  endIndex: number;
  startIndex: number;
  /**
   * `closed`: ended by its closing tag (or self-closing). `interrupted`:
   * another tool tag started first. `unclosed`: the text ended first.
   */
  status: "closed" | "interrupted" | "unclosed";
  toolName: string;
}

interface NextToolTag {
  index: number;
  length: number;
  name: string;
  selfClosing: boolean;
}

/**
 * The next `<name>` or self-closing `<name/>` at or after `from`, in the tag
 * grammar the body scanner uses (`matchSelfClosingToolTag`). The shared
 * scanner's pattern also takes line breaks and long runs of blanks around
 * the name; those stay text here, so a body never runs past a tag that would
 * start a call outside it.
 */
export function findNextYamlToolTag(
  text: string,
  from: number,
  name: string
): NextToolTag | null {
  const openTag = `<${name}>`;
  const openIndex = text.indexOf(openTag, from);
  let self = findSelfClosingTag(text, name, from);
  while (self !== null && (openIndex === -1 || self.index < openIndex)) {
    if (matchSelfClosingToolTag(text, self.index, name) >= 0) {
      return {
        index: self.index,
        length: self.length,
        name,
        selfClosing: true,
      };
    }
    self = findSelfClosingTag(text, name, self.index + 1);
  }
  return openIndex === -1
    ? null
    : { index: openIndex, length: openTag.length, name, selfClosing: false };
}

/** The earliest tool tag of any name at or after `from` (see above). */
export function findEarliestYamlToolTag(
  text: string,
  toolNames: readonly string[],
  from = 0
): NextToolTag | null {
  let best: NextToolTag | null = null;
  for (const name of toolNames) {
    const next = findNextYamlToolTag(text, from, name);
    if (next && (best === null || next.index < best.index)) {
      best = next;
    }
  }
  return best;
}

/**
 * Finds the earliest tool tag at or after a position. Each name's next tag
 * is cached and only searched again once the position passes it, so a full
 * left-to-right pass stays linear per tool name.
 */
function createNextToolTagFinder(
  text: string,
  toolNames: readonly string[]
): (from: number) => NextToolTag | null {
  const cache = new Map<string, NextToolTag | null>();
  return (from) => {
    let best: NextToolTag | null = null;
    for (const name of toolNames) {
      let next = cache.get(name);
      if (next === undefined || (next !== null && next.index < from)) {
        next = findNextYamlToolTag(text, from, name);
        cache.set(name, next);
      }
      if (next && (best === null || next.index < best.index)) {
        best = next;
      }
    }
    return best;
  };
}

/**
 * Splits text into yaml-xml tool calls, left to right. A call's body ends
 * where `YamlBodyScanner` says, so the tool's own tags inside its YAML values
 * stay part of the value. The stream parser makes the same decisions on the
 * same text.
 */
export function findToolCalls(
  text: string,
  toolNames: string[],
  from = 0
): ToolCallMatch[] {
  const names = [...new Set(toolNames.filter((name) => name.length > 0))];
  const nameSet: ReadonlySet<string> = new Set(names);
  const nextToolTag = createNextToolTagFinder(text, names);
  const toolCalls: ToolCallMatch[] = [];

  let searchIndex = from;
  while (searchIndex < text.length) {
    const tag = nextToolTag(searchIndex);
    if (tag === null) {
      break;
    }
    const { index: startIndex, name: toolName } = tag;

    if (tag.selfClosing) {
      const endIndex = startIndex + tag.length;
      toolCalls.push({
        toolName,
        startIndex,
        endIndex,
        content: "",
        status: "closed",
        complete: true,
      });
      searchIndex = endIndex;
      continue;
    }

    const contentStart = startIndex + tag.length;
    const scan = new YamlBodyScanner(toolName, nameSet, contentStart).scan(
      text,
      true
    );
    if (scan.kind === "closed") {
      toolCalls.push({
        toolName,
        startIndex,
        endIndex: scan.closeEnd,
        content: text.slice(contentStart, scan.contentEnd),
        status: "closed",
        complete: true,
      });
      searchIndex = scan.closeEnd;
      continue;
    }
    if (scan.kind === "pending") {
      break;
    }
    // An unclosed call ends where the next call starts, or takes the rest
    // of the text (including a closing tag cut off at the very end).
    const endIndex =
      scan.kind === "interrupted" ? scan.contentEnd : text.length;
    toolCalls.push({
      toolName,
      startIndex,
      endIndex,
      content: text.slice(contentStart, scan.contentEnd),
      status: scan.kind,
      complete: scan.complete,
    });
    searchIndex = endIndex;
  }

  return toolCalls;
}
