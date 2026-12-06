import { xmlNameCharsEndAt } from "../../../shared/xml-name";
import { WHITESPACE_REGEX } from "../../utils/primitives/regex-constants";

export type XmlScannerToken =
  | { kind: "eof"; nextPos: number }
  | { kind: "special"; nextPos: number }
  | { kind: "close"; name: string; start: number; nextPos: number }
  | {
      kind: "open";
      name: string;
      selfClosing: boolean;
      start: number;
      nextPos: number;
    };

export function consumeWhitespace(text: string, index: number): number {
  let i = index;
  while (i < text.length && WHITESPACE_REGEX.test(text.charAt(i))) {
    i += 1;
  }
  return i;
}

const CDATA_OPEN = "<![CDATA[";
const CDATA_CLOSE = "]]>";

function skipSpecialSegment(text: string, lt: number): number | null {
  if (text.startsWith(CDATA_OPEN, lt)) {
    // A CDATA section is value text up to `]]>`, even when it holds `>` or
    // tags; one that never closes runs to the end of the text.
    const close = text.indexOf(CDATA_CLOSE, lt + CDATA_OPEN.length);
    return close === -1 ? text.length : close + CDATA_CLOSE.length;
  }
  const next = text[lt + 1];
  if (next === "!" || next === "?") {
    const gt = text.indexOf(">", lt + 1);
    return gt === -1 ? text.length : gt + 1;
  }
  return null;
}

function consumeOpenTag(
  text: string,
  lt: number
): { name: string; selfClosing: boolean; nextPos: number } | "text" | null {
  let p = lt + 1;
  while (p < text.length && WHITESPACE_REGEX.test(text[p])) {
    p += 1;
  }
  const nameStart = p;
  p = xmlNameCharsEndAt(text, p);
  const name = text.slice(nameStart, p);
  if (name.length === 0) {
    return "text";
  }
  if (p >= text.length) {
    return null;
  }
  const afterName = text[p];
  if (
    afterName !== ">" &&
    afterName !== "/" &&
    !WHITESPACE_REGEX.test(afterName)
  ) {
    return "text";
  }
  // `i <3 ? a : b` is text: a tag cannot hold another `<` before its `>`.
  // Scanning only up to the next `<` keeps long code values linear.
  let q = p;
  while (q < text.length && text[q] !== ">" && text[q] !== "<") {
    q += 1;
  }
  if (q >= text.length) {
    return null;
  }
  if (text[q] === "<") {
    return "text";
  }
  let r = q - 1;
  while (r >= nameStart && WHITESPACE_REGEX.test(text[r])) {
    r -= 1;
  }
  const selfClosing = text[r] === "/";
  return { name, selfClosing, nextPos: q + 1 };
}

export function nextTagToken(text: string, fromPos: number): XmlScannerToken {
  const lt = text.indexOf("<", fromPos);
  if (lt === -1 || lt + 1 >= text.length) {
    return { kind: "eof", nextPos: text.length };
  }
  const next = text[lt + 1];
  const specialEnd = skipSpecialSegment(text, lt);
  if (specialEnd !== null) {
    return { kind: "special", nextPos: specialEnd };
  }
  if (next === "/") {
    let p = lt + 2;
    while (p < text.length && WHITESPACE_REGEX.test(text[p])) {
      p += 1;
    }
    const nameStart = p;
    p = xmlNameCharsEndAt(text, p);
    const name = text.slice(nameStart, p);
    if (name.length === 0) {
      return { kind: "special", nextPos: lt + 1 };
    }
    while (p < text.length && WHITESPACE_REGEX.test(text[p])) {
      p += 1;
    }
    if (p >= text.length) {
      return { kind: "eof", nextPos: text.length };
    }
    if (text[p] !== ">") {
      return { kind: "special", nextPos: lt + 1 };
    }
    return { kind: "close", name, start: lt, nextPos: p + 1 };
  }
  const open = consumeOpenTag(text, lt);
  if (open === null) {
    return { kind: "eof", nextPos: text.length };
  }
  if (open === "text") {
    return { kind: "special", nextPos: lt + 1 };
  }
  return {
    kind: "open",
    name: open.name,
    selfClosing: open.selfClosing,
    start: lt,
    nextPos: open.nextPos,
  };
}
