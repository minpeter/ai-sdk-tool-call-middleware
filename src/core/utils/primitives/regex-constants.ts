/**
 * Shared regex constants used across protocol implementations
 */

import { XML_NAME_CHAR_SOURCE } from "../../../shared/xml-name";

/**
 * Matches one XML name character: a letter in any script, a digit, `_`, `:`,
 * `.` or `-` (the shared rxml name rule). Tests a single UTF-16 unit; use
 * `xmlNameCharsEndAt` to read whole names by code point.
 */
export const NAME_CHAR_RE = new RegExp(XML_NAME_CHAR_SOURCE, "u");

/**
 * Matches any whitespace character
 */
export const WHITESPACE_REGEX = /\s/;
