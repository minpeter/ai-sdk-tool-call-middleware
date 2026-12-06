import type { LanguageModelV4FunctionTool } from "@ai-sdk/provider";
import { parse } from "../../../rxml";
import { getArrayItemSchema } from "../../../rxml/schema/container-schema";
import { readRawStringValuePrefix } from "../../../rxml/utils/raw-text";
import { getSchemaType, schemaAllowsNull } from "../../../schema-coerce";
import { stringifyToolInputWithSchema } from "../../utils/streaming/tool-input-streaming";
import {
  analyzeXmlFragmentForProgress,
  buildEmptyTrailingStringTagProgressContent,
  findTrailingUnclosedStringTag,
} from "./progress-analysis";
import {
  getObjectSchemaPropertyNames,
  getObjectSchemaStringPropertyNames,
  getSchemaObjectProperty,
  isStrictStringSchemaProperty,
  isStringOrNullableStringSchemaProperty,
  schemaAllowsArrayType,
} from "./schema-introspection";

/**
 * False when `value` is an array whose items must be objects but one is not:
 * a partial candidate read an item wrapper as something else (an `<item>`
 * wrapper around an object whose property is also `item`), and the final
 * input would not extend it.
 */
function itemsFitObjectSchema(
  value: unknown,
  schemaProperty: unknown
): boolean {
  if (!Array.isArray(value)) {
    return true;
  }
  const itemSchema = getArrayItemSchema(schemaProperty);
  if (getSchemaType(itemSchema) !== "object") {
    return true;
  }
  const nullAllowed = schemaAllowsNull(itemSchema);
  return value.every((item) =>
    item === null
      ? nullAllowed
      : typeof item === "object" && !Array.isArray(item)
  );
}

function isStableXmlProgressCandidate(options: {
  candidate: string;
  parsed: unknown;
  toolSchema: unknown;
}): boolean {
  const { candidate, parsed, toolSchema } = options;
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return false;
  }

  const structure = analyzeXmlFragmentForProgress(candidate);
  if (!structure) {
    return false;
  }

  const schemaProperties = getObjectSchemaPropertyNames(toolSchema);
  if (!schemaProperties || schemaProperties.size === 0) {
    return false;
  }

  const parsedObject = parsed as Record<string, unknown>;
  const uniqueTopLevelTags = new Set(structure.topLevelTagNames);
  for (const tagName of uniqueTopLevelTags) {
    if (!schemaProperties.has(tagName)) {
      continue;
    }
    const schemaProperty = getSchemaObjectProperty(toolSchema, tagName);
    if (
      schemaProperty &&
      schemaAllowsArrayType(schemaProperty) &&
      !Array.isArray(parsedObject[tagName])
    ) {
      return false;
    }
    if (!itemsFitObjectSchema(parsedObject[tagName], schemaProperty)) {
      return false;
    }
  }

  if (structure.topLevelTagNames.length === 1) {
    const [onlyTopLevelTag] = structure.topLevelTagNames;
    if (
      !schemaProperties ||
      schemaProperties.size === 0 ||
      !schemaProperties.has(onlyTopLevelTag)
    ) {
      return false;
    }
  }

  return true;
}

export interface XmlStreamProgressResult {
  fullInput: string | null;
  /**
   * Name of the trailing unclosed string property tag when the progress
   * result came from the empty-trailing-string-tag repair branch. While this
   * branch is active, appended chunks that contain no tag boundary characters
   * cannot change the progress result, which lets the streaming caller skip
   * recomputation entirely (see emitToolInputProgress in morph-xml-protocol).
   */
  trailingStringTag: string | null;
  /**
   * Present when the trailing tag's value can be live-streamed: the property
   * is exactly string-typed (the value is its raw text, decoded only when
   * fully escaped, so `readRawStringValuePrefix` of the raw text so far is
   * always a prefix of the final value) and the repaired parse produced an
   * args object to build progress candidates from.
   * `bodyStart` is the offset in toolContent where the raw value begins.
   */
  trailingValueStreaming: {
    argsBase: Record<string, unknown>;
    bodyStart: number;
  } | null;
}

export function parseXmlContentForStreamProgress(params: {
  toolContent: string;
  toolName: string;
  toolSchema: unknown;
  parseOptions?: Record<string, unknown>;
  tools: LanguageModelV4FunctionTool[];
}): string | null {
  return parseXmlContentForStreamProgressWithMeta(params).fullInput;
}

const NULL_TEXT = "null";

/**
 * Whether the open trailing value of a property that admits null (a nullable
 * string) can still read as `null` once it closes: its text so far, without a
 * trailing tag fragment and trimmed, is a prefix of `null`. Progress must not
 * commit such a value to a string yet, or the final `null` would not extend
 * the emitted input.
 */
function trailingValueCouldBeNull(
  toolSchema: unknown,
  tagName: string,
  rawValue: string | undefined
): boolean {
  if (
    isStrictStringSchemaProperty(toolSchema, tagName) ||
    !schemaAllowsNull(getSchemaObjectProperty(toolSchema, tagName))
  ) {
    return false;
  }
  if (rawValue === undefined) {
    return true;
  }
  const lt = rawValue.lastIndexOf("<");
  const settled =
    lt !== -1 && !rawValue.includes(">", lt) ? rawValue.slice(0, lt) : rawValue;
  // Unwrap CDATA and hold back from any entity prefix so `<![CDATA[null]]>`
  // and `&#110;ull` stay deferred until the value cannot resolve to `null`.
  return NULL_TEXT.startsWith(readRawStringValuePrefix(settled).trim());
}

function resolveTrailingStringTagProgress(options: {
  toolContent: string;
  toolSchema: unknown;
  tryParse: (content: string) => unknown | null;
  tryStringify: (args: unknown) => string | null;
}): XmlStreamProgressResult | null {
  const { toolContent, toolSchema, tryParse, tryStringify } = options;
  const stringPropertyNames = getObjectSchemaStringPropertyNames(toolSchema);
  if (!stringPropertyNames || stringPropertyNames.size === 0) {
    return null;
  }
  const trailingStringTag = findTrailingUnclosedStringTag({
    toolContent,
    stringPropertyNames,
  });
  if (!trailingStringTag) {
    return null;
  }
  if (!isStringOrNullableStringSchemaProperty(toolSchema, trailingStringTag)) {
    return null;
  }
  const emptyRepair = buildEmptyTrailingStringTagProgressContent({
    toolContent,
    tagName: trailingStringTag,
  });
  if (
    trailingValueCouldBeNull(
      toolSchema,
      trailingStringTag,
      emptyRepair ? toolContent.slice(emptyRepair.bodyStart) : undefined
    )
  ) {
    return null;
  }
  const repaired =
    emptyRepair?.content ?? `${toolContent}</${trailingStringTag}>`;
  const parsedRepaired = tryParse(repaired);
  if (parsedRepaired === null) {
    return null;
  }
  const canStreamValue =
    emptyRepair !== null &&
    typeof parsedRepaired === "object" &&
    !Array.isArray(parsedRepaired) &&
    isStrictStringSchemaProperty(toolSchema, trailingStringTag);
  return {
    fullInput: tryStringify(parsedRepaired),
    trailingStringTag,
    trailingValueStreaming: canStreamValue
      ? {
          argsBase: parsedRepaired as Record<string, unknown>,
          bodyStart: emptyRepair.bodyStart,
        }
      : null,
  };
}

export function parseXmlContentForStreamProgressWithMeta({
  toolContent,
  toolName,
  toolSchema,
  parseOptions,
  tools,
}: {
  toolContent: string;
  toolName: string;
  toolSchema: unknown;
  parseOptions?: Record<string, unknown>;
  tools: LanguageModelV4FunctionTool[];
}): XmlStreamProgressResult {
  const tryParse = (content: string): unknown | null => {
    try {
      return parse(content, toolSchema, {
        ...(parseOptions ?? {}),
        repair: false,
        onError: undefined,
      });
    } catch {
      return null;
    }
  };
  const tryStringify = (args: unknown): string | null => {
    try {
      return stringifyToolInputWithSchema({
        toolName,
        args,
        tools,
      });
    } catch {
      return null;
    }
  };

  const strictFull = tryParse(toolContent);
  if (
    strictFull !== null &&
    isStableXmlProgressCandidate({
      candidate: toolContent,
      parsed: strictFull,
      toolSchema,
    })
  ) {
    return {
      fullInput: tryStringify(strictFull),
      trailingStringTag: null,
      trailingValueStreaming: null,
    };
  }

  const trailingResult = resolveTrailingStringTagProgress({
    toolContent,
    toolSchema,
    tryParse,
    tryStringify,
  });
  if (trailingResult) {
    return trailingResult;
  }

  let searchEnd = toolContent.length;
  while (searchEnd > 0) {
    const gtIndex = toolContent.lastIndexOf(">", searchEnd - 1);
    if (gtIndex === -1) {
      break;
    }
    const candidate = toolContent.slice(0, gtIndex + 1);
    if (!analyzeXmlFragmentForProgress(candidate)) {
      searchEnd = gtIndex;
      continue;
    }
    const parsedCandidate = tryParse(candidate);
    if (
      parsedCandidate !== null &&
      isStableXmlProgressCandidate({
        candidate,
        parsed: parsedCandidate,
        toolSchema,
      })
    ) {
      return {
        fullInput: tryStringify(parsedCandidate),
        trailingStringTag: null,
        trailingValueStreaming: null,
      };
    }
    searchEnd = gtIndex;
  }

  return {
    fullInput: null,
    trailingStringTag: null,
    trailingValueStreaming: null,
  };
}
