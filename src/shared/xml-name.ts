/**
 * The XML tag-name rule shared by every scanner (rxml, morph-xml, yaml-xml).
 *
 * Names are whatever the morph-xml formatter writes for a property or tool
 * name: letters in any script, digits, `_`, `:`, `.` and `-`, where a digit
 * cannot start one (`user.id`, `café`, `도시`). Regexes built from these
 * sources need the `u` flag, so letters outside the BMP match as one code
 * point instead of two UTF-16 halves.
 */
export const XML_NAME_CHAR_SOURCE = String.raw`[\p{L}\p{M}\p{N}_.:-]`;
export const XML_NAME_START_SOURCE = String.raw`[\p{L}_:]`;
export const XML_NAME_SOURCE = `${XML_NAME_START_SOURCE}${XML_NAME_CHAR_SOURCE}*`;

const NAME_AT_REGEX = new RegExp(XML_NAME_SOURCE, "uy");
const NAME_CHARS_AT_REGEX = new RegExp(`${XML_NAME_CHAR_SOURCE}*`, "uy");

/** End of the XML name starting at `pos`, or `pos` when none starts there. */
export function xmlNameEndAt(s: string, pos: number): number {
  NAME_AT_REGEX.lastIndex = pos;
  return NAME_AT_REGEX.test(s) ? NAME_AT_REGEX.lastIndex : pos;
}

/** End of the run of XML name characters at `pos` (no start-character rule). */
export function xmlNameCharsEndAt(s: string, pos: number): number {
  NAME_CHARS_AT_REGEX.lastIndex = pos;
  return NAME_CHARS_AT_REGEX.test(s) ? NAME_CHARS_AT_REGEX.lastIndex : pos;
}
