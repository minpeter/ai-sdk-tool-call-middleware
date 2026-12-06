/**
 * Raw content extraction utilities for string-typed properties.
 */

import {
  findMatchingCloseTag,
  readCloseTagAt,
  readOpenTagAt,
  skipSpecialConstruct,
} from "./tag-navigation";

function updateBestMatch(
  depth: number,
  bestDepth: number,
  contentStart: number,
  contentEnd: number
): { start: number; end: number; depth: number } | null {
  if (depth < bestDepth) {
    return { start: contentStart, end: contentEnd, depth };
  }
  return null;
}

function processTargetTag(options: {
  xmlContent: string;
  tagEnd: number;
  isSelfClosing: boolean;
  target: string;
  len: number;
  depth: number;
  bestDepth: number;
}): { start: number; end: number; depth: number } | null {
  const { xmlContent, tagEnd, isSelfClosing, target, len, depth, bestDepth } =
    options;
  const contentStart = tagEnd + 1;

  if (isSelfClosing) {
    return updateBestMatch(depth, bestDepth, contentStart, contentStart);
  }

  const closePos = findMatchingCloseTag(xmlContent, contentStart, target, len);
  if (closePos !== -1) {
    return updateBestMatch(depth, bestDepth, contentStart, closePos);
  }
  return null;
}

interface OpenTagStack {
  indicesByName: Map<string, number[]>;
  names: string[];
}

function createOpenTagStack(): OpenTagStack {
  return { indicesByName: new Map(), names: [] };
}

function pushOpenTag(stack: OpenTagStack, name: string): void {
  const index = stack.names.length;
  stack.names.push(name);
  const list = stack.indicesByName.get(name);
  if (list) {
    list.push(index);
  } else {
    stack.indicesByName.set(name, [index]);
  }
}

function popOpenTag(stack: OpenTagStack, closeName: string): void {
  const list = stack.indicesByName.get(closeName);
  if (!list || list.length === 0) {
    return;
  }
  const targetIndex = list.at(-1);
  if (targetIndex === undefined) {
    return;
  }
  for (let idx = stack.names.length - 1; idx >= targetIndex; idx -= 1) {
    const popped = stack.names.pop();
    if (popped === undefined) {
      continue;
    }
    const poppedList = stack.indicesByName.get(popped);
    if (!poppedList) {
      continue;
    }
    poppedList.pop();
    if (poppedList.length === 0) {
      stack.indicesByName.delete(popped);
    }
  }
}

function advancePastCloseTag(
  xmlContent: string,
  i: number,
  len: number,
  openStack?: OpenTagStack
): number {
  const closeTag = readCloseTagAt(xmlContent, i, len);
  if (!closeTag) {
    return i;
  }
  if (openStack) {
    popOpenTag(openStack, closeTag.name);
  }
  return closeTag.end;
}

/**
 * Extract raw inner content from XML string for a specific tag.
 */
export function extractRawInner(
  xmlContent: string,
  tagName: string
): string | undefined {
  const len = xmlContent.length;
  const target = tagName;
  let bestStart = -1;
  let bestEnd = -1;
  let bestDepth = Number.POSITIVE_INFINITY;

  let i = 0;
  const openStack = createOpenTagStack();

  while (i < len) {
    const lt = xmlContent.indexOf("<", i);
    if (lt === -1 || lt + 1 >= len) {
      break;
    }
    i = lt + 1;

    const specialPos = skipSpecialConstruct(xmlContent, i, len);
    if (specialPos !== -1) {
      i = specialPos;
      continue;
    }

    if (xmlContent[i] === "/") {
      i = advancePastCloseTag(xmlContent, i, len, openStack);
      continue;
    }

    const openTag = readOpenTagAt(xmlContent, i, len);
    if (!openTag) {
      continue;
    }

    const bestMatch =
      openTag.name === target
        ? processTargetTag({
            xmlContent,
            tagEnd: openTag.tagEnd,
            isSelfClosing: openTag.isSelfClosing,
            target,
            len,
            depth: openStack.names.length,
            bestDepth,
          })
        : null;
    if (bestMatch) {
      bestStart = bestMatch.start;
      bestEnd = bestMatch.end;
      bestDepth = bestMatch.depth;
    }
    if (!openTag.isSelfClosing) {
      pushOpenTag(openStack, openTag.name);
    }
    i = openTag.tagEnd + 1;
  }

  if (bestStart !== -1) {
    return xmlContent.slice(bestStart, bestEnd);
  }
}

function processOpeningTag(options: {
  xmlContent: string;
  tagEnd: number;
  isSelfClosing: boolean;
  target: string;
  len: number;
  ranges: Array<{ start: number; end: number }>;
}): number {
  const { xmlContent, tagEnd, isSelfClosing, target, len, ranges } = options;
  const contentStart = tagEnd + 1;

  if (isSelfClosing) {
    ranges.push({ start: contentStart, end: contentStart });
    return contentStart;
  }

  const closePos = findMatchingCloseTag(xmlContent, contentStart, target, len);
  if (closePos !== -1) {
    ranges.push({ start: contentStart, end: closePos });
    const gt = xmlContent.indexOf(">", closePos);
    return gt === -1 ? len : gt + 1;
  }

  return -1;
}

/**
 * Find all inner content ranges for a given tag name at any depth.
 */
export function findAllInnerRanges(
  xmlContent: string,
  tagName: string
): Array<{ start: number; end: number }> {
  const len = xmlContent.length;
  const target = tagName;
  const ranges: Array<{ start: number; end: number }> = [];

  let i = 0;

  while (i < len) {
    const lt = xmlContent.indexOf("<", i);
    if (lt === -1 || lt + 1 >= len) {
      break;
    }
    i = lt + 1;

    const ch = xmlContent[i];
    const specialPos = skipSpecialConstruct(xmlContent, i, len);
    if (specialPos !== -1) {
      i = specialPos;
      continue;
    }

    if (ch === "/") {
      const closeTag = readCloseTagAt(xmlContent, i, len);
      if (closeTag) {
        i = closeTag.end;
      }
      continue;
    }

    const openTag = readOpenTagAt(xmlContent, i, len);
    if (!openTag) {
      continue;
    }

    if (openTag.name !== target) {
      i = openTag.tagEnd + 1;
      continue;
    }

    const nextPos = processOpeningTag({
      xmlContent,
      tagEnd: openTag.tagEnd,
      isSelfClosing: openTag.isSelfClosing,
      target,
      len,
      ranges,
    });
    if (nextPos === -1) {
      break;
    }
    i = nextPos;
  }

  return ranges;
}

function findTopLevelTargetRange(options: {
  xmlContent: string;
  tagEnd: number;
  isSelfClosing: boolean;
  target: string;
  len: number;
}): { start: number; end: number } | undefined {
  const { xmlContent, tagEnd, isSelfClosing, target, len } = options;
  const contentStart = tagEnd + 1;

  if (isSelfClosing) {
    return { start: contentStart, end: contentStart };
  }

  const closePos = findMatchingCloseTag(xmlContent, contentStart, target, len);
  if (closePos !== -1) {
    return { start: contentStart, end: closePos };
  }
}

/**
 * Find the first top-level range for a tag.
 */
export function findFirstTopLevelRange(
  xmlContent: string,
  tagName: string
): { start: number; end: number } | undefined {
  const len = xmlContent.length;
  const target = tagName;

  let i = 0;
  const openStack = createOpenTagStack();

  while (i < len) {
    const lt = xmlContent.indexOf("<", i);
    if (lt === -1 || lt + 1 >= len) {
      return;
    }
    i = lt + 1;

    const specialPos = skipSpecialConstruct(xmlContent, i, len);
    if (specialPos !== -1) {
      i = specialPos;
      continue;
    }

    if (xmlContent[i] === "/") {
      i = advancePastCloseTag(xmlContent, i, len, openStack);
      continue;
    }

    const openTag = readOpenTagAt(xmlContent, i, len);
    if (!openTag) {
      continue;
    }

    if (openStack.names.length === 0 && openTag.name === target) {
      return findTopLevelTargetRange({
        xmlContent,
        tagEnd: openTag.tagEnd,
        isSelfClosing: openTag.isSelfClosing,
        target,
        len,
      });
    }
    if (!openTag.isSelfClosing) {
      pushOpenTag(openStack, openTag.name);
    }
    i = openTag.tagEnd + 1;
  }
}

function isPositionExcluded(
  pos: number,
  excludeRanges?: Array<{ start: number; end: number }>
): boolean {
  if (!excludeRanges || excludeRanges.length === 0) {
    return false;
  }
  for (const r of excludeRanges) {
    if (pos >= r.start && pos < r.end) {
      return true;
    }
  }
  return false;
}

/**
 * Count tag occurrences, excluding specified ranges.
 */
export function countTagOccurrences(
  xmlContent: string,
  tagName: string,
  excludeRanges?: Array<{ start: number; end: number }>,
  shouldSkipFirst = true
): number {
  const len = xmlContent.length;
  const target = tagName;

  let i = 0;
  let count = 0;
  let skipFirstLocal = shouldSkipFirst;

  while (i < len) {
    const lt = xmlContent.indexOf("<", i);
    if (lt === -1) {
      break;
    }
    i = lt + 1;
    if (i >= len) {
      break;
    }

    const specialPos = skipSpecialConstruct(xmlContent, i, len);
    if (specialPos !== -1) {
      i = specialPos;
      continue;
    }
    if (xmlContent[i] === "/") {
      i = advancePastCloseTag(xmlContent, i, len);
      continue;
    }

    const openTag = readOpenTagAt(xmlContent, i, len);
    if (!openTag) {
      continue;
    }
    if (openTag.name === target && !isPositionExcluded(lt, excludeRanges)) {
      if (skipFirstLocal) {
        skipFirstLocal = false;
      } else {
        count += 1;
      }
    }
    i = openTag.tagEnd + 1;
  }

  return count;
}
