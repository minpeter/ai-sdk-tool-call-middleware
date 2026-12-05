/**
 * How a tool-call body ends, read with the tool's schema: used to tell a
 * call whose last argument was cut off from one that is only missing its
 * closing tool tag.
 */

import { unwrapJsonSchema } from "../../schema-coerce";
import { scanTopLevelElements } from "../core/top-level-elements";
import { getStringTypedProperties } from "./coercion";
import { containerType } from "./container-schema";

export type ToolBodyEnding =
  /** Only complete argument elements (and whitespace). */
  | "complete"
  /** Nothing but whitespace. */
  | "empty"
  /** The last argument element (or its tag) was never closed. */
  | "open-argument"
  /** Text outside the argument elements: not a plain element body. */
  | "text";

function jsonContainerNames(schema: unknown): Set<string> {
  const unwrapped = unwrapJsonSchema(schema);
  const properties =
    unwrapped && typeof unwrapped === "object"
      ? (unwrapped as { properties?: unknown }).properties
      : undefined;
  const names = new Set<string>();
  if (properties && typeof properties === "object") {
    for (const [name, propertySchema] of Object.entries(properties)) {
      if (containerType(propertySchema)) {
        names.add(name);
      }
    }
  }
  return names;
}

export function classifyToolBodyEnding(
  body: string,
  schema: unknown
): ToolBodyEnding {
  const scan = scanTopLevelElements(body, {
    rawTextNames: getStringTypedProperties(schema),
    jsonNames: jsonContainerNames(schema),
  });
  if (scan.hasText) {
    return "text";
  }
  if (scan.trailing === "open-element" || scan.trailing === "partial-tag") {
    return "open-argument";
  }
  return scan.elements.length === 0 ? "empty" : "complete";
}
