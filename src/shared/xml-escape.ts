const XML_ESCAPE_CANDIDATE_REGEX = /[&<>"']/;
const XML_MINIMAL_TEXT_CANDIDATE_REGEX = /[&<>]/;
const XML_MINIMAL_ATTR_CANDIDATE_REGEX = /[&<"']/;
const XML_ENTITY_REGEX =
  /&#(?:x([0-9a-fA-F]+)|(\d+));|&(lt|gt|quot|apos|amp);/g;
const NAMED_XML_ENTITIES: Record<string, string> = {
  amp: "&",
  apos: "'",
  gt: ">",
  lt: "<",
  quot: '"',
};
const MAX_XML_CODE_POINT = 0x10_ff_ff;

/**
 * Escape XML special characters used in element content and attribute values.
 *
 * References (W3C XML 1.0, Fifth Edition):
 * - 2.4 Character Data and Markup: '<' and '&' MUST NOT appear literally in content;
 *   they MUST be escaped. '>' MUST be escaped in the sequence ']]>' and MAY be
 *   escaped otherwise. Spec: https://www.w3.org/TR/2008/REC-xml-20081126/
 * - 3.1 Start-Tags, End-Tags, and Empty-Element Tags (AttValue [10]): attribute
 *   values are quoted with ' or ", and the matching quote MUST be escaped inside.
 * - 4.6 Predefined Entities: amp, lt, gt, apos, quot MUST be recognized by all
 *   XML processors. Spec: https://www.w3.org/TR/2008/REC-xml-20081126/#sec-predefined-ent
 *
 * We conservatively escape &, <, >, ", ' using the predefined entities.
 */
export function escapeXml(text: string): string {
  // Fast path: most content has no escapable characters; skip the five
  // replace passes (and their intermediate allocations) entirely.
  if (!XML_ESCAPE_CANDIDATE_REGEX.test(text)) {
    return text;
  }
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

/**
 * Minimal escaping for character data per XML 1.0 §2.4.
 * - Escape '&' and '<' always
 * - Escape only the ']]>' sequence by turning '>' into '&gt;' in that context
 */
export function escapeXmlMinimalText(text: string): string {
  // Fast path: no '&', '<', or '>' means neither the always-escaped
  // characters nor the ']]>' sequence can occur.
  if (!XML_MINIMAL_TEXT_CANDIDATE_REGEX.test(text)) {
    return text;
  }
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/]]>/g, "]]&gt;");
}

/**
 * Minimal escaping for attribute values per XML 1.0 §3.1 (AttValue [10]).
 * - Escape '&' and '<' always
 * - Escape only the wrapper quote among ' or "
 */
export function escapeXmlMinimalAttr(
  value: string,
  wrapper: '"' | "'" = '"'
): string {
  // Fast path: no escapable character for either wrapper quote style.
  if (!XML_MINIMAL_ATTR_CANDIDATE_REGEX.test(value)) {
    return value;
  }
  let escaped = value.replace(/&/g, "&amp;").replace(/</g, "&lt;");
  if (wrapper === '"') {
    escaped = escaped.replace(/"/g, "&quot;");
  } else {
    escaped = escaped.replace(/'/g, "&apos;");
  }
  return escaped;
}

function decodeXmlCharacterReference(
  match: string,
  hex: string | undefined,
  decimal: string | undefined
): string {
  const codePoint =
    hex === undefined
      ? Number.parseInt(decimal ?? "", 10)
      : Number.parseInt(hex, 16);
  if (
    Number.isInteger(codePoint) &&
    codePoint >= 0 &&
    codePoint <= MAX_XML_CODE_POINT
  ) {
    return String.fromCodePoint(codePoint);
  }
  return match;
}

/**
 * Unescape XML entities and numeric character references in a single pass
 * so decoded references (e.g. `&#38;lt;`) are not decoded a second time.
 */
export function unescapeXml(text: string): string {
  // Fast path: every entity and character reference starts with '&'.
  if (!text.includes("&")) {
    return text;
  }
  return text.replace(
    XML_ENTITY_REGEX,
    (
      match: string,
      hex: string | undefined,
      decimal: string | undefined,
      named: string | undefined
    ) => {
      if (named !== undefined) {
        return NAMED_XML_ENTITIES[named] ?? match;
      }
      return decodeXmlCharacterReference(match, hex, decimal);
    }
  );
}

const XML_ENTITY_AT_REGEX = /&(?:#(?:x[0-9a-fA-F]+|\d+)|lt|gt|quot|apos|amp);/y;
const XML_ENTITY_PREFIX_REGEX =
  /^&(?:#(?:x[0-9a-fA-F]*|\d*)|l|lt|g|gt|q|qu|quo|quot|a|ap|apo|apos|am|amp)?$/;
const XML_ANGLE_ENTITY_REGEX = /&(?:lt|gt);/;
const XML_TEXT_ENTITY_REGEX = /&(lt|gt|amp);/g;

/**
 * Whether `text` has an `&` that does not start an entity. In a value still
 * streaming in, an `&` at the end that could still grow into one is not
 * counted yet.
 */
function hasBareAmpersand(text: string, streaming: boolean): boolean {
  let at = text.indexOf("&");
  while (at !== -1) {
    XML_ENTITY_AT_REGEX.lastIndex = at;
    if (
      !(
        XML_ENTITY_AT_REGEX.test(text) ||
        (streaming && XML_ENTITY_PREFIX_REGEX.test(text.slice(at)))
      )
    ) {
      return true;
    }
    at = text.indexOf("&", at + 1);
  }
  return false;
}

/**
 * Decodes a value only when the model evidently XML-escaped all of it.
 *
 * Tag-delimited protocols deliver values raw: models usually write code as
 * is, and decoding would corrupt literal entities (`replace(/&/g, "&amp;")`).
 * Some models escape their values instead (`i &lt;= 10`). A value counts as
 * escaped when it holds at least one entity and no bare `<` or bare `&` (an
 * `&` that does not start an entity): a raw writer leaves those, an escaper
 * cannot. `>` is ignored, since escapers often leave it raw.
 */
export function decodeIfFullyXmlEscaped(value: string): string {
  if (
    !value.includes("&") ||
    value.includes("<") ||
    hasBareAmpersand(value, false)
  ) {
    return value;
  }
  return unescapeXml(value);
}

/**
 * For a value still streaming in, the longest prefix that the final
 * `decodeIfFullyXmlEscaped` result is sure to start with. Text before the
 * first `&` never changes. From there on, the value is known to be raw once
 * a bare `<` or bare `&` appears; until then the decision waits for the end
 * of the value.
 */
export function stableFullyXmlEscapedPrefix(partial: string): string {
  const firstAmp = partial.indexOf("&");
  if (
    firstAmp === -1 ||
    partial.includes("<") ||
    hasBareAmpersand(partial, true)
  ) {
    return partial;
  }
  return partial.slice(0, firstAmp);
}

/**
 * True when `text` has at least one XML angle-bracket entity (`&lt;` or `&gt;`)
 * and no bare `<` or bare `&`. Used to detect inline JSON inside XML elements
 * where an XML-aware model escaped `<`/`>`/`&` to keep the enclosing XML valid,
 * while leaving raw JSON (and literal `&amp;`/`&quot;`/`&#...;` without angle
 * escaping) untouched.
 */
export function isXmlAngleEscapedText(text: string): boolean {
  return (
    XML_ANGLE_ENTITY_REGEX.test(text) &&
    !text.includes("<") &&
    !hasBareAmpersand(text, false)
  );
}

/**
 * Single-pass decode of XML character-data text entities (`&lt;`, `&gt;`,
 * `&amp;`). Leaves `&quot;`, `&apos;`, and numeric references untouched and
 * never double-decodes `&amp;lt;`.
 */
export function decodeXmlTextEntities(text: string): string {
  if (!text.includes("&")) {
    return text;
  }
  return text.replace(
    XML_TEXT_ENTITY_REGEX,
    (_match: string, named: string) => {
      if (named === "lt") {
        return "<";
      }
      if (named === "gt") {
        return ">";
      }
      return "&";
    }
  );
}
