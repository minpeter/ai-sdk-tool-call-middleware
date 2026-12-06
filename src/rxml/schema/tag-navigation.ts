import { xmlNameEndAt } from "../../shared/xml-name";
import { skipQuoted } from "../utils/helpers";

const WHITESPACE_REGEX = /\s/;

function skipDoctype(xmlContent: string, i: number, len: number): number {
  const gt = xmlContent.indexOf(">", i + 1);
  return gt === -1 ? len : gt + 1;
}

function skipComment(xmlContent: string, i: number, len: number): number {
  const close = xmlContent.indexOf("-->", i + 3);
  if (close !== -1) {
    return close + 3;
  }
  const gt = xmlContent.indexOf(">", i + 1);
  return gt === -1 ? len : gt + 1;
}

function skipCdata(xmlContent: string, i: number, len: number): number {
  const close = xmlContent.indexOf("]]>", i + 8);
  return close === -1 ? len : close + 3;
}

function skipProcessingInstruction(
  xmlContent: string,
  i: number,
  len: number
): number {
  const close = xmlContent.indexOf("?>", i + 1);
  return close === -1 ? len : close + 2;
}

/**
 * Skip special XML constructs (comments, CDATA, DOCTYPE, processing instructions).
 * Returns the new position after the construct, or -1 if not a special construct.
 */
export function skipSpecialConstruct(
  xmlContent: string,
  i: number,
  len: number
): number {
  const ch = xmlContent[i];

  if (ch === "!") {
    if (xmlContent.startsWith("DOCTYPE", i + 1)) {
      return skipDoctype(xmlContent, i, len);
    }
    if (xmlContent.startsWith("--", i + 1)) {
      return skipComment(xmlContent, i, len);
    }
    if (xmlContent.startsWith("[CDATA[", i + 1)) {
      return skipCdata(xmlContent, i, len);
    }
    const gt = xmlContent.indexOf(">", i + 1);
    return gt === -1 ? len : gt + 1;
  }

  if (ch === "?") {
    return skipProcessingInstruction(xmlContent, i, len);
  }

  return -1;
}

function skipWs(xmlContent: string, start: number, len: number): number {
  let pos = start;
  while (pos < len && WHITESPACE_REGEX.test(xmlContent[pos])) {
    pos += 1;
  }
  return pos;
}

/**
 * Parse tag name starting at position i.
 */
export function parseTagName(
  xmlContent: string,
  i: number,
  len: number
): { name: string; pos: number } {
  const j = Math.min(xmlNameEndAt(xmlContent, i), len);
  return { name: xmlContent.slice(i, j), pos: j };
}

/**
 * Skip to the end of a tag (finding the closing > or />).
 */
export function skipToTagEnd(
  xmlContent: string,
  start: number,
  len: number
): { pos: number; isSelfClosing: boolean } {
  let k = start;
  let isSelfClosing = false;

  while (k < len) {
    const c = xmlContent[k];
    if (c === '"' || c === "'") {
      k = skipQuoted(xmlContent, k);
      continue;
    }
    if (c === ">") {
      break;
    }
    if (c === "/" && xmlContent[k + 1] === ">") {
      isSelfClosing = true;
      k += 1;
      break;
    }
    k += 1;
  }

  return { pos: k, isSelfClosing };
}

function findValidatedOpenTagEnd(
  xmlContent: string,
  start: number,
  len: number
): { pos: number; isSelfClosing: boolean } | null {
  let k = start;
  while (k < len) {
    const c = xmlContent[k];
    if (c === '"' || c === "'") {
      const afterQuote = skipQuoted(xmlContent, k);
      if (
        afterQuote <= k + 1 ||
        afterQuote > len ||
        xmlContent[afterQuote - 1] !== c
      ) {
        return null;
      }
      k = afterQuote;
      continue;
    }
    if (c === "<") {
      return null;
    }
    if (c === ">") {
      let prev = k - 1;
      while (prev >= start && WHITESPACE_REGEX.test(xmlContent[prev])) {
        prev -= 1;
      }
      return {
        pos: k,
        isSelfClosing: prev >= start && xmlContent[prev] === "/",
      };
    }
    k += 1;
  }
  return null;
}

/**
 * Read a well-formed opening tag starting at `i` (right after `<`), or `null`
 * if the `<` is plain text (e.g. `a < b`, `x <= 10`, unclosed attribute quote).
 */
export function readOpenTagAt(
  xmlContent: string,
  i: number,
  len: number
): { name: string; tagEnd: number; isSelfClosing: boolean } | null {
  const tagInfo = parseTagName(xmlContent, i, len);
  if (!tagInfo.name) {
    return null;
  }
  const after = xmlContent[tagInfo.pos];
  if (
    after !== ">" &&
    after !== "/" &&
    (after === undefined || !WHITESPACE_REGEX.test(after))
  ) {
    return null;
  }
  const end = findValidatedOpenTagEnd(xmlContent, tagInfo.pos, len);
  if (!end) {
    return null;
  }
  return {
    name: tagInfo.name,
    tagEnd: end.pos,
    isSelfClosing: end.isSelfClosing,
  };
}

/**
 * Read a well-formed closing tag starting at `i` (the `/` right after `<`),
 * or `null` if `</` is plain text (e.g. regex `/<\//`).
 */
export function readCloseTagAt(
  xmlContent: string,
  i: number,
  len: number
): { name: string; end: number } | null {
  const nameStart = skipWs(xmlContent, i + 1, len);
  const tagInfo = parseTagName(xmlContent, nameStart, len);
  if (!tagInfo.name) {
    return null;
  }
  const gt = skipWs(xmlContent, tagInfo.pos, len);
  if (gt >= len || xmlContent[gt] !== ">") {
    return null;
  }
  return { name: tagInfo.name, end: gt + 1 };
}

function stepCloseTagSearch(
  xmlContent: string,
  nextLt: number,
  tagName: string,
  len: number,
  depth: number
): { depth: number; found: boolean; nextPos: number } {
  const nx = nextLt + 1;
  const specialPos = skipSpecialConstruct(xmlContent, nx, len);
  if (specialPos !== -1) {
    return { depth, found: false, nextPos: specialPos };
  }

  if (xmlContent[nx] === "/") {
    const closeTag = readCloseTagAt(xmlContent, nx, len);
    if (closeTag && closeTag.name === tagName) {
      const nextDepth = depth - 1;
      return nextDepth === 0
        ? { depth: 0, found: true, nextPos: nextLt }
        : { depth: nextDepth, found: false, nextPos: closeTag.end };
    }
    return { depth, found: false, nextPos: nextLt + 1 };
  }

  if (parseTagName(xmlContent, nx, len).name === tagName) {
    const openTag = readOpenTagAt(xmlContent, nx, len);
    if (openTag) {
      return {
        depth: openTag.isSelfClosing ? depth : depth + 1,
        found: false,
        nextPos: openTag.tagEnd + 1,
      };
    }
  }
  return { depth, found: false, nextPos: nextLt + 1 };
}

/**
 * Find the matching closing tag for a given opening tag.
 * Returns the position of the start of the closing tag, or -1 if not found.
 */
export function findMatchingCloseTag(
  xmlContent: string,
  startPos: number,
  tagName: string,
  len: number
): number {
  let pos = startPos;
  let depth = 1;

  while (pos < len) {
    const nextLt = xmlContent.indexOf("<", pos);
    if (nextLt === -1 || nextLt + 1 >= len) {
      break;
    }
    const {
      depth: nextDepth,
      found,
      nextPos,
    } = stepCloseTagSearch(xmlContent, nextLt, tagName, len, depth);
    if (found) {
      return nextPos;
    }
    depth = nextDepth;
    pos = nextPos;
  }

  return -1;
}
