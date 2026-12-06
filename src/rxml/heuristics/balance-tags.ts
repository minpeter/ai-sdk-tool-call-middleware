import { XML_NAME_CHAR_SOURCE, xmlNameEndAt } from "../../shared/xml-name";
import { shieldStringTagsWithPlaceholders } from "../core/parse-preprocessing";
import { getStringTypedProperties } from "../schema/coercion";

const MALFORMED_CLOSE_SOURCE = `</\\s+(${XML_NAME_CHAR_SOURCE}+)\\s*>`;
const MALFORMED_CLOSE_RE_G = new RegExp(MALFORMED_CLOSE_SOURCE, "gu");
/**
 * Codex `update_plan` live regression compatibility (see
 * `update-plan.normalize-close-tag.test.ts`): models occasionally omit the
 * closing `</step>` between adjacent plan entries (`</status><step><step>`).
 */
const STATUS_TO_STEP_BOUNDARY_RE = /<\/status>\s*<step>/g;
const WHITESPACE_REGEX = /\s/;
const INDEX_NAME_AT_RE = /\d+/y;
const TAG_NAME_END_CHARS = new Set([">", "/"]);

function skipWs(s: string, p: number, len: number): number {
  let idx = p;
  while (idx < len && WHITESPACE_REGEX.test(s[idx])) {
    idx += 1;
  }
  return idx;
}

/**
 * The element name at `p` (right after `<` or `</`): an XML name, which
 * cannot start with a digit or whitespace, or an all-digit index name
 * (`<0>`). Empty when no name starts there, so code such as `i < n`, `<3` or
 * `<|tag|>` stays text instead of opening an element.
 */
function parseTagNameAt(s: string, p: number): { name: string; pos: number } {
  const nameEnd = xmlNameEndAt(s, p);
  if (nameEnd > p) {
    return { name: s.slice(p, nameEnd), pos: nameEnd };
  }
  INDEX_NAME_AT_RE.lastIndex = p;
  if (INDEX_NAME_AT_RE.test(s)) {
    const indexEnd = INDEX_NAME_AT_RE.lastIndex;
    const after = s[indexEnd];
    if (after === ">" || (after === "/" && s[indexEnd + 1] === ">")) {
      return { name: s.slice(p, indexEnd), pos: indexEnd };
    }
  }
  return { name: "", pos: p };
}

function findSpecialConstructEnd(src: string, lt: number): number {
  if (src[lt + 1] === "?") {
    const close = src.indexOf("?>", lt + 2);
    return close === -1 ? src.length : close + 2;
  }
  if (src.startsWith("<!-", lt)) {
    const close = src.indexOf("-->", lt + (src[lt + 3] === "-" ? 4 : 3));
    return close === -1 ? src.length : close + 3;
  }
  if (
    src[lt + 2] === "[" &&
    src[lt + 8] === "[" &&
    src.slice(lt + 3, lt + 8).toLowerCase() === "cdata"
  ) {
    const close = src.indexOf("]]>", lt + 9);
    return close === -1 ? src.length : close + 3;
  }
  const gt = src.indexOf(">", lt + 1);
  return gt === -1 ? src.length : gt + 1;
}

function handleSpecialTagSegment(
  src: string,
  lt: number,
  out: string[]
): number {
  const end = findSpecialConstructEnd(src, lt);
  out.push(src.slice(lt, end));
  return end;
}

function handleClosingTagSegment(
  src: string,
  lt: number,
  out: string[],
  stack: string[]
): number {
  const len = src.length;
  const { name, pos } = parseTagNameAt(src, lt + 2);
  const p = skipWs(src, pos, len);
  if (!name || src[p] !== ">") {
    // Not a closing tag (`</` in code): text, kept as written.
    out.push("<");
    return lt + 1;
  }
  const closingText = src.slice(lt, p + 1);
  const idx = stack.lastIndexOf(name);
  if (idx !== -1) {
    for (let k = stack.length - 1; k > idx; k -= 1) {
      out.push(`</${stack[k]}>`);
      stack.pop();
    }
    out.push(closingText);
    stack.pop();
  }
  return p + 1;
}

/**
 * Index of the `>` ending a tag whose name ends at `from`, or -1 when a `<`
 * or the end of the text comes first (the `<` was text). Stopping at the
 * next `<` keeps the balancer linear on code full of `<`.
 */
function tagEndBeforeNextLt(src: string, from: number): number {
  for (let i = from; i < src.length; i += 1) {
    const ch = src[i];
    if (ch === ">") {
      return i;
    }
    if (ch === "<") {
      return -1;
    }
  }
  return -1;
}

function handleOpeningTagSegment(
  src: string,
  lt: number,
  out: string[],
  stack: string[]
): number {
  const { name, pos } = parseTagNameAt(src, lt + 1);
  const after = src[pos] ?? "";
  const q = name ? tagEndBeforeNextLt(src, pos) : -1;
  if (
    !(
      name &&
      (TAG_NAME_END_CHARS.has(after) || WHITESPACE_REGEX.test(after))
    ) ||
    q === -1
  ) {
    // Not an element start (`a < b`, `<3`, `<|tag|>`, `Array<T` ...): text.
    out.push("<");
    return lt + 1;
  }
  let r = q - 1;
  while (r > pos && WHITESPACE_REGEX.test(src[r])) {
    r -= 1;
  }
  const selfClosing = src[r] === "/";
  out.push(src.slice(lt, q + 1));
  if (!selfClosing) {
    stack.push(name);
  }
  return q + 1;
}

export function balanceTags(xml: string): string {
  const src = xml
    .replace(MALFORMED_CLOSE_RE_G, "</$1>")
    .replace(STATUS_TO_STEP_BOUNDARY_RE, "</status></step><step>");
  let i = 0;
  const len = src.length;
  const out: string[] = [];
  const stack: string[] = [];

  while (i < len) {
    const lt = src.indexOf("<", i);
    if (lt === -1) {
      out.push(src.slice(i));
      break;
    }
    out.push(src.slice(i, lt));
    if (lt + 1 >= len) {
      break;
    }
    const next = src[lt + 1];
    if (next === "!" || next === "?") {
      i = handleSpecialTagSegment(src, lt, out);
      continue;
    }
    if (next === "/") {
      i = handleClosingTagSegment(src, lt, out, stack);
      continue;
    }
    i = handleOpeningTagSegment(src, lt, out, stack);
  }

  for (let k = stack.length - 1; k >= 0; k -= 1) {
    out.push(`</${stack[k]}>`);
  }
  return out.join("");
}

function restorePlaceholdersOnce(
  text: string,
  originalContentMap: Map<string, string>
): string {
  if (originalContentMap.size === 0) {
    return text;
  }
  const out: string[] = [];
  let cursor = 0;
  for (const [placeholder, original] of originalContentMap) {
    const idx = text.indexOf(placeholder, cursor);
    if (idx === -1) {
      continue;
    }
    out.push(text.slice(cursor, idx), original);
    cursor = idx + placeholder.length;
  }
  if (cursor < text.length) {
    out.push(text.slice(cursor));
  }
  return out.join("");
}

/**
 * Balances unclosed/malformed XML tags while shielding already-closed leaf
 * string properties so literal HTML/code snippets (such as `'</div>'`) inside
 * them are never stripped or rewritten.
 */
export function balanceTagsWithSchema(xml: string, schema: unknown): string {
  if (schema === undefined) {
    return balanceTags(xml);
  }
  const { originalContentMap, xmlInnerForParsing } =
    shieldStringTagsWithPlaceholders(
      xml,
      getStringTypedProperties(schema),
      undefined,
      schema
    );
  const balanced = balanceTags(xmlInnerForParsing);
  return restorePlaceholdersOnce(balanced, originalContentMap);
}
