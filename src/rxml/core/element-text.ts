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
const nodesWithCdata = new WeakSet<RXMLNode>();

export function recordElementHasCdata(node: RXMLNode): void {
  nodesWithCdata.add(node);
}

export function elementHasCdata(node: RXMLNode): boolean {
  return nodesWithCdata.has(node);
}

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
 * The decoded text of an element whose only content the model XML-escaped,
 * or undefined when its text is read as written.
 */
export function decodedElementText(node: RXMLNode): string | undefined {
  return decodedTextByNode.get(node);
}
