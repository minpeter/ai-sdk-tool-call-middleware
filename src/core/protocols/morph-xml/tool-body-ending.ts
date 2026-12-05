import type { ToolBodyEnding } from "../../../rxml/schema/tool-body";
import { classifyToolBodyEnding } from "../../../rxml/schema/tool-body";

const PARTIAL_CLOSING_TAG_REGEX = /^<(?:\/\s*([^\s<>/]*)\s*)?$/;

/**
 * The body without a closing tool tag the text was cut inside (`<`, `</`,
 * `</wri`): only the tool's closing tag is missing there, not an argument.
 */
export function withoutPartialClosingTag(
  body: string,
  toolName: string
): string {
  const lt = body.lastIndexOf("<");
  if (lt === -1) {
    return body;
  }
  const match = PARTIAL_CLOSING_TAG_REGEX.exec(body.slice(lt));
  if (!match) {
    return body;
  }
  const namePrefix = match[1] ?? "";
  return toolName.startsWith(namePrefix) ? body.slice(0, lt) : body;
}

/**
 * How the body of a call the text ended inside (generate: end of text;
 * stream: finish) ends. The call is kept only when "complete": every
 * argument element was closed and only the tool's closing tag is missing.
 */
export function unclosedToolBodyEnding(
  body: string,
  toolName: string,
  schema: unknown
): ToolBodyEnding {
  return classifyToolBodyEnding(
    withoutPartialClosingTag(body, toolName),
    schema
  );
}
