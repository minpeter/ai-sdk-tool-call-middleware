import { findNextToolTag } from "../../utils/xml/xml-tool-tag-scanner";
import { YamlBodyScanner } from "./body-scanner";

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
        const match = findNextToolTag(text, from, name);
        next = match
          ? {
              index: match.tagStart,
              length: match.tagLength,
              name,
              selfClosing: match.isSelfClosing,
            }
          : null;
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
