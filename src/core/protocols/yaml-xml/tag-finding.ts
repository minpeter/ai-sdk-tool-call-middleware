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

export interface NextToolTag {
  index: number;
  length: number;
  name: string;
  selfClosing: boolean;
}

/**
 * The next self-closing `<name/>` at or after `from`, in the tag grammar the
 * body scanner uses (`matchSelfClosingToolTag`). The shared scanner's
 * pattern also takes line breaks and long runs of blanks around the name;
 * those stay text here, so a body never runs past a tag that would start a
 * call outside it.
 */
function findNextSelfClosingTag(
  text: string,
  from: number,
  name: string
): NextToolTag | null {
  let self = findSelfClosingTag(text, name, from);
  while (self !== null) {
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
  return null;
}

function findNextOpenTag(
  text: string,
  from: number,
  name: string
): NextToolTag | null {
  const openTag = `<${name}>`;
  const index = text.indexOf(openTag, from);
  return index === -1
    ? null
    : { index, length: openTag.length, name, selfClosing: false };
}

function earlier(
  a: NextToolTag | null,
  b: NextToolTag | null
): NextToolTag | null {
  if (a === null || (b !== null && b.index < a.index)) {
    return b;
  }
  return a;
}

/** The earliest tool tag of any name at or after `from` (see above). */
export function findEarliestYamlToolTag(
  text: string,
  toolNames: readonly string[],
  from = 0
): NextToolTag | null {
  let best: NextToolTag | null = null;
  for (const name of toolNames) {
    best = earlier(best, findNextOpenTag(text, from, name));
    best = earlier(best, findNextSelfClosingTag(text, from, name));
  }
  return best;
}

/**
 * Finds the earliest tool tag at or after a position that never decreases.
 * Each name's next open tag and next self-closing tag are cached separately
 * and only searched again once the position passes them (a search that
 * found none is final), so a full left-to-right pass stays linear per name.
 */
function createNextToolTagFinder(
  text: string,
  toolNames: readonly string[]
): (from: number) => NextToolTag | null {
  const cache = new Map<string, NextToolTag | null>();
  const cached = (
    key: string,
    from: number,
    find: () => NextToolTag | null
  ): NextToolTag | null => {
    let next = cache.get(key);
    if (next === undefined || (next !== null && next.index < from)) {
      next = find();
      cache.set(key, next);
    }
    return next;
  };
  return (from) => {
    let best: NextToolTag | null = null;
    for (const name of toolNames) {
      best = earlier(
        best,
        cached(`<${name}>`, from, () => findNextOpenTag(text, from, name))
      );
      best = earlier(
        best,
        cached(`<${name}/>`, from, () =>
          findNextSelfClosingTag(text, from, name)
        )
      );
    }
    return best;
  };
}

/** The call starting with `tag`, read with `YamlBodyScanner`. */
function readToolCall(
  text: string,
  tag: NextToolTag,
  nameSet: ReadonlySet<string>
): ToolCallMatch | null {
  const { index: startIndex, name: toolName } = tag;
  if (tag.selfClosing) {
    return {
      toolName,
      startIndex,
      endIndex: startIndex + tag.length,
      content: "",
      status: "closed",
      complete: true,
    };
  }
  const contentStart = startIndex + tag.length;
  const scan = new YamlBodyScanner(toolName, nameSet, contentStart).scan(
    text,
    true
  );
  if (scan.kind === "closed") {
    return {
      toolName,
      startIndex,
      endIndex: scan.closeEnd,
      content: text.slice(contentStart, scan.contentEnd),
      status: "closed",
      complete: true,
    };
  }
  if (scan.kind === "pending") {
    return null;
  }
  // An unclosed call ends where the next call starts, or takes the rest of
  // the text (including a closing tag cut off at the very end).
  return {
    toolName,
    startIndex,
    endIndex: scan.kind === "interrupted" ? scan.contentEnd : text.length,
    content: text.slice(contentStart, scan.contentEnd),
    status: scan.kind,
    complete: scan.complete,
  };
}

export interface ToolCallReader {
  /** The next tool tag at or after `from`; `from` should not decrease. */
  nextTag: (from: number) => NextToolTag | null;
  /** The call that `tag` starts, or null when none can be read. */
  readCall: (tag: NextToolTag) => ToolCallMatch | null;
}

/**
 * Reads yaml-xml tool calls left to right, one at a time, so a caller can
 * skip ahead (past a foreign block) without searching the text again: tags
 * are cached per name, and only the calls actually read are scanned.
 */
export function createToolCallReader(
  text: string,
  toolNames: string[]
): ToolCallReader {
  const names = [...new Set(toolNames.filter((name) => name.length > 0))];
  const nameSet: ReadonlySet<string> = new Set(names);
  const nextToolTag = createNextToolTagFinder(text, names);
  return {
    nextTag: nextToolTag,
    readCall: (tag) => readToolCall(text, tag, nameSet),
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
  const reader = createToolCallReader(text, toolNames);
  const toolCalls: ToolCallMatch[] = [];
  let searchIndex = from;
  while (searchIndex < text.length) {
    const tag = reader.nextTag(searchIndex);
    const call = tag && reader.readCall(tag);
    if (!call) {
      break;
    }
    toolCalls.push(call);
    searchIndex = call.endIndex;
  }
  return toolCalls;
}
