import {
  decodeIfFullyXmlEscaped,
  stableFullyXmlEscapedPrefix,
} from "../../shared/xml-escape";

/**
 * String values arrive as the model wrote them. Entities are decoded only
 * when the model evidently XML-escaped the whole value (see
 * `decodeIfFullyXmlEscaped`); otherwise they stay as written. CDATA section
 * markers are removed, their content kept verbatim.
 */

const CDATA_OPEN = "<![CDATA[";
const CDATA_CLOSE = "]]>";

/**
 * The value text inside `<![CDATA[ ... ]]>` sections with the markers
 * removed. Sections and plain text concatenate in order; a section that is
 * never closed runs to the end of the text.
 */
export function unwrapCdataSections(raw: string): string {
  let start = raw.indexOf(CDATA_OPEN);
  if (start === -1) {
    return raw;
  }
  let out = "";
  let cursor = 0;
  while (start !== -1) {
    out += raw.slice(cursor, start);
    const contentStart = start + CDATA_OPEN.length;
    const end = raw.indexOf(CDATA_CLOSE, contentStart);
    if (end === -1) {
      return out + raw.slice(contentStart);
    }
    out += raw.slice(contentStart, end);
    cursor = end + CDATA_CLOSE.length;
    start = raw.indexOf(CDATA_OPEN, cursor);
  }
  return out + raw.slice(cursor);
}

/** Length of the longest suffix of `text` that is a proper prefix of `token`. */
function partialTokenSuffixLength(text: string, token: string): number {
  const max = Math.min(text.length, token.length - 1);
  for (let length = max; length > 0; length -= 1) {
    if (token.startsWith(text.slice(text.length - length))) {
      return length;
    }
  }
  return 0;
}

/**
 * Like {@link unwrapCdataSections} for a value that is still streaming in:
 * the result is always a prefix of the unwrapped final value. A trailing
 * partial `<![CDATA[` (outside a section) or partial `]]>` (inside one) is
 * held back until the next chunk decides what it is.
 */
export function unwrapCdataSectionsPrefix(raw: string): string {
  let out = "";
  let cursor = 0;
  while (cursor < raw.length) {
    const start = raw.indexOf(CDATA_OPEN, cursor);
    if (start === -1) {
      const rest = raw.slice(cursor);
      return (
        out +
        rest.slice(0, rest.length - partialTokenSuffixLength(rest, CDATA_OPEN))
      );
    }
    out += raw.slice(cursor, start);
    const contentStart = start + CDATA_OPEN.length;
    const end = raw.indexOf(CDATA_CLOSE, contentStart);
    if (end === -1) {
      const content = raw.slice(contentStart);
      return (
        out +
        content.slice(
          0,
          content.length - partialTokenSuffixLength(content, CDATA_CLOSE)
        )
      );
    }
    out += raw.slice(contentStart, end);
    cursor = end + CDATA_CLOSE.length;
  }
  return out;
}

/**
 * The string value for the raw text of an element: decoded when the model
 * XML-escaped all of it, then with CDATA sections unwrapped. The decision is
 * made on the raw text, so a value holding CDATA (and thus `<`) is never
 * decoded and CDATA content stays verbatim. `literalLtMarker` is what the
 * repair wrote in place of a bare `<` (see `chooseLiteralLtMarker`); a value
 * holding it had a bare `<` and is raw.
 */
export function readRawStringValue(
  raw: string,
  literalLtMarker?: string
): string {
  const hadBareLt =
    literalLtMarker !== undefined &&
    literalLtMarker.length > 0 &&
    raw.includes(literalLtMarker);
  const decoded = hadBareLt ? raw : decodeIfFullyXmlEscaped(raw);
  return decoded === raw ? unwrapCdataSections(raw) : decoded;
}

/**
 * Like {@link readRawStringValue} for a value that is still streaming in:
 * always a prefix of the final value. Text from the first entity on is held
 * back until the value is known to be raw or ends.
 */
export function readRawStringValuePrefix(raw: string): string {
  return unwrapCdataSectionsPrefix(stableFullyXmlEscapedPrefix(raw));
}
