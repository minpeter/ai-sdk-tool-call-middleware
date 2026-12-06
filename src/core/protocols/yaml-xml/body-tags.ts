import { XML_NAME_CHAR_SOURCE } from "../../../shared/xml-name";

/** A tag or text that is cut off: more text could change the answer. */
export const PARTIAL = -2;

export const LF = 10;
export const CR = 13;
export const SPACE = 32;
export const TAB = 9;
export const LT = 60;
export const GT = 62;
export const SLASH = 47;
export const DASH = 45;
export const COLON = 58;
export const HASH = 35;
export const DQUOTE = 34;
export const SQUOTE = 39;
export const BACKSLASH = 92;
export const LBRACKET = 91;
export const RBRACKET = 93;
export const LBRACE = 123;
export const RBRACE = 125;
export const COMMA = 44;
export const PIPE = 124;
export const PLUS = 43;
export const DIGIT_1 = 49;
export const DIGIT_9 = 57;

export function isBlank(code: number): boolean {
  return code === SPACE || code === TAB || code === CR;
}

export function isSeparator(code: number): boolean {
  return isBlank(code) || code === LF;
}

export function isChompingOrIndent(code: number): boolean {
  return code === DASH || code === PLUS || (code >= DIGIT_1 && code <= DIGIT_9);
}

export function skipBlanks(text: string, from: number): number {
  let p = from;
  while (p < text.length && isBlank(text.charCodeAt(p))) {
    p += 1;
  }
  return p;
}

/** Blanks allowed in a tag's gaps (`</ probe >`); more is not a tag. */
const MAX_TAG_BLANKS = 16;
const NAME_CHAR_AT_REGEX = new RegExp(XML_NAME_CHAR_SOURCE, "uy");

/** End of a tag gap's blanks, or -1 when the gap is too long to be a tag. */
export function skipTagBlanks(text: string, from: number): number {
  let p = from;
  while (p < text.length && isBlank(text.charCodeAt(p))) {
    if (p - from >= MAX_TAG_BLANKS) {
      return -1;
    }
    p += 1;
  }
  return p;
}

export function isNameCharAt(text: string, at: number): boolean {
  NAME_CHAR_AT_REGEX.lastIndex = at;
  return NAME_CHAR_AT_REGEX.test(text);
}

/**
 * The tag name `name` at `at`: the index after it, -1 when another name is
 * there, or PARTIAL when the text ends before that is known. Reads at most
 * `name.length + 1` characters.
 */
export function matchTagName(text: string, at: number, name: string): number {
  if (text.length - at < name.length) {
    return name.startsWith(text.slice(at)) ? PARTIAL : -1;
  }
  if (!text.startsWith(name, at)) {
    return -1;
  }
  const end = at + name.length;
  if (end >= text.length) {
    return PARTIAL;
  }
  return isNameCharAt(text, end) ? -1 : end;
}

/**
 * The closing tag `</toolName>` (a few blanks allowed around the name) at
 * `at`: the index after its `>`, -1 when there is none, or PARTIAL when the
 * text ends before that is known.
 */
export function matchClosingTag(
  text: string,
  at: number,
  toolName: string
): number {
  if (at + 1 >= text.length) {
    return PARTIAL;
  }
  if (text.charCodeAt(at + 1) !== SLASH) {
    return -1;
  }
  const nameStart = skipTagBlanks(text, at + 2);
  if (nameStart < 0) {
    return -1;
  }
  if (nameStart >= text.length) {
    return PARTIAL;
  }
  const nameEnd = matchTagName(text, nameStart, toolName);
  if (nameEnd < 0) {
    return nameEnd;
  }
  const gt = skipTagBlanks(text, nameEnd);
  if (gt < 0) {
    return -1;
  }
  if (gt >= text.length) {
    return PARTIAL;
  }
  return text.charCodeAt(gt) === GT ? gt + 1 : -1;
}

function matchSelfClosingAfterName(text: string, nameEnd: number): number {
  const slash = skipTagBlanks(text, nameEnd);
  if (slash < 0) {
    return -1;
  }
  if (slash >= text.length) {
    return PARTIAL;
  }
  if (text.charCodeAt(slash) !== SLASH) {
    return -1;
  }
  if (slash + 1 >= text.length) {
    return PARTIAL;
  }
  return text.charCodeAt(slash + 1) === GT ? slash + 2 : -1;
}

/**
 * The self-closing tag `<name/>` at `at`, with a few blanks allowed after
 * the name: the index after its `>`, -1 when there is none, or PARTIAL when
 * the text ends before that is known. This is the yaml-xml tag grammar for
 * both the body scanner and the tag finder.
 */
export function matchSelfClosingToolTag(
  text: string,
  at: number,
  name: string
): number {
  const nameEnd = matchTagName(text, at + 1, name);
  if (nameEnd < 0) {
    return nameEnd;
  }
  return matchSelfClosingAfterName(text, nameEnd);
}

/**
 * A known tool's open tag at `at`, in the shapes the tag finder accepts:
 * `<name>`, or a self-closing `<name/>` with optional blanks before `/>`.
 * True, false, or PARTIAL when the text ends before that is known.
 */
export function matchToolOpenTag(
  text: string,
  at: number,
  toolNames: ReadonlySet<string>
): boolean | typeof PARTIAL {
  let partial = false;
  for (const name of toolNames) {
    const nameEnd = matchTagName(text, at + 1, name);
    if (nameEnd === PARTIAL) {
      partial = true;
      continue;
    }
    if (nameEnd < 0) {
      continue;
    }
    if (text.charCodeAt(nameEnd) === GT) {
      return true;
    }
    const selfEnd = matchSelfClosingAfterName(text, nameEnd);
    if (selfEnd === PARTIAL) {
      partial = true;
    } else if (selfEnd >= 0) {
      return true;
    }
  }
  return partial ? PARTIAL : false;
}
