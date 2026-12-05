import { readRawStringValue } from "../utils/raw-text";

function restorePlaceholderString(
  value: string,
  placeholderMap: Map<string, string>,
  literalLtMarker: string | undefined
): string {
  if (value.startsWith("__RXML_PLACEHOLDER_")) {
    const original = placeholderMap.get(value);
    return original === undefined
      ? value
      : readRawStringValue(original, literalLtMarker);
  }
  return value;
}

function restorePlaceholdersInObject(
  object: Record<string, unknown>,
  textNodeName: string,
  restorer: (value: unknown) => unknown
): Record<string, unknown> {
  const result: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(object)) {
    const restored = restorer(value);
    result[key] =
      key === textNodeName && typeof restored === "string"
        ? restored.trim()
        : restored;
  }
  return result;
}

export function createPlaceholderRestorer(
  placeholderMap: Map<string, string>,
  textNodeName: string,
  literalLtMarker?: string
): (value: unknown) => unknown {
  const restore = (value: unknown): unknown => {
    if (value == null) {
      return value;
    }
    if (typeof value === "string") {
      return restorePlaceholderString(value, placeholderMap, literalLtMarker);
    }
    if (Array.isArray(value)) {
      return value.map(restore);
    }
    if (typeof value === "object") {
      return restorePlaceholdersInObject(
        value as Record<string, unknown>,
        textNodeName,
        restore
      );
    }
    return value;
  };
  return restore;
}
