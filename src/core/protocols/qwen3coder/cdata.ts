/**
 * CDATA handling for Qwen3Coder-family parameter values.
 *
 * Values are raw text, decoded only when the model XML-escaped all of a
 * string value (see value-decoding.ts). A `<![CDATA[…]]>` section in a value
 * is unwrapped to its literal content, never decoded (a value holding one
 * holds a `<`, so it is not fully escaped), so a value that contains call
 * markup (`</parameter>`, `</function>`, `</tool_call>`, …) or entity text
 * can be carried inside one (see renderQwen3CoderParamValueText for the
 * writing side).
 *
 * Structural scans (call blocks, close tags, call openers, parameter
 * boundaries) run on a same-length mask of the text in which every CDATA
 * section is blanked out, and slice the original text by the indices they
 * find. Generate and stream use the same mask, so both see the same
 * structure.
 */
import { toLowerCaseSameLength } from "./call-syntax";

const CDATA_OPEN = "<![CDATA[";
const CDATA_CLOSE = "]]>";
const CDATA_MASK_CHAR = "\u0001";

/**
 * Returns `text` with every CDATA section replaced by filler characters of
 * the same length. With `final` false (a stream that can still grow), an
 * unterminated section hides everything after its opener, because its
 * terminator may arrive in a later chunk. With `final` true, an unterminated
 * opener is plain text.
 */
export function maskCdataSections(text: string, final = true): string {
  let open = text.indexOf(CDATA_OPEN);
  if (open === -1) {
    return text;
  }
  const pieces: string[] = [];
  let cursor = 0;
  while (open !== -1) {
    const close = text.indexOf(CDATA_CLOSE, open + CDATA_OPEN.length);
    if (close === -1) {
      if (final) {
        break;
      }
      pieces.push(
        text.slice(cursor, open),
        CDATA_MASK_CHAR.repeat(text.length - open)
      );
      return pieces.join("");
    }
    const end = close + CDATA_CLOSE.length;
    pieces.push(text.slice(cursor, open), CDATA_MASK_CHAR.repeat(end - open));
    cursor = end;
    open = text.indexOf(CDATA_OPEN, cursor);
  }
  pieces.push(text.slice(cursor));
  return pieces.join("");
}

/**
 * Where text that can still grow may turn out to be inside a CDATA section:
 * the opener of an unterminated section, or a trailing partial opener
 * (`<![CD`). Null when every section is closed.
 */
export function findOpenCdataStart(text: string): number | null {
  let cursor = 0;
  let open = text.indexOf(CDATA_OPEN);
  while (open !== -1) {
    const close = text.indexOf(CDATA_CLOSE, open + CDATA_OPEN.length);
    if (close === -1) {
      return open;
    }
    cursor = close + CDATA_CLOSE.length;
    open = text.indexOf(CDATA_OPEN, cursor);
  }
  const maxLength = Math.min(CDATA_OPEN.length - 1, text.length - cursor);
  for (let length = maxLength; length > 0; length -= 1) {
    if (text.endsWith(CDATA_OPEN.slice(0, length))) {
      return text.length - length;
    }
  }
  return null;
}

/** Lowercased CDATA mask for case-insensitive structural scans. */
export function cdataMaskedLower(text: string, final = true): string {
  return toLowerCaseSameLength(maskCdataSections(text, final));
}

/**
 * `text.matchAll(re)` that ignores matches starting inside CDATA sections.
 * `re` must be global; each match's text is sliced from the original.
 */
export function matchAllOutsideCdata(
  text: string,
  re: RegExp
): Array<{ index: number; text: string }> {
  const masked = maskCdataSections(text);
  return Array.from(masked.matchAll(re), (match) => {
    const index = match.index ?? 0;
    return { index, text: text.slice(index, index + match[0].length) };
  });
}

/**
 * Replaces every complete CDATA section in `value` with its content, left
 * to right. An opener with no terminator stays as literal text.
 */
export function unwrapCdataSections(value: string): string {
  let open = value.indexOf(CDATA_OPEN);
  if (open === -1) {
    return value;
  }
  const pieces: string[] = [];
  let cursor = 0;
  while (open !== -1) {
    const contentStart = open + CDATA_OPEN.length;
    const close = value.indexOf(CDATA_CLOSE, contentStart);
    if (close === -1) {
      break;
    }
    pieces.push(value.slice(cursor, open), value.slice(contentStart, close));
    cursor = close + CDATA_CLOSE.length;
    open = value.indexOf(CDATA_OPEN, cursor);
  }
  pieces.push(value.slice(cursor));
  return pieces.join("");
}
