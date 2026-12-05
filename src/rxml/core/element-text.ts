/**
 * Decoded text of elements whose whole content the model XML-escaped.
 *
 * The tokenizer keeps element text as written. When an element holds one run
 * of text and nothing else (no CDATA, comment or child element), it also
 * records the text decoded by `decodeIfFullyXmlEscaped`, if that differs.
 * Only string values use it: JSON, numbers and other text are read as
 * written. It is kept beside the tree, keyed by node, so the tree itself
 * stays as written.
 */

import { decodeIfFullyXmlEscaped } from "../../shared/xml-escape";
import type { RXMLNode } from "./types";

const decodedTextByNode = new WeakMap<RXMLNode, string>();

/**
 * Records the decoded form of `text`, the only content of `node`.
 * `literalLtMarker` is what the repair wrote in place of a bare `<`; text
 * holding it had a bare `<` and is raw.
 */
export function recordElementText(
  node: RXMLNode,
  text: string,
  literalLtMarker: string | undefined
): void {
  if (
    !text.includes("&") ||
    (literalLtMarker !== undefined &&
      literalLtMarker.length > 0 &&
      text.includes(literalLtMarker))
  ) {
    return;
  }
  const decoded = decodeIfFullyXmlEscaped(text);
  if (decoded !== text) {
    decodedTextByNode.set(node, decoded);
  }
}

/**
 * The text of an element read as a string value: decoded when the model
 * XML-escaped all of it, otherwise as written. Undefined unless the element
 * holds only text.
 */
export function stringElementText(node: RXMLNode): string | undefined {
  const [only] = node.children;
  if (node.children.length !== 1 || typeof only !== "string") {
    return;
  }
  return decodedTextByNode.get(node) ?? only;
}
