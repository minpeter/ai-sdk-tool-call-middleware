/**
 * Main XML parser that integrates tokenization, schema awareness, and error tolerance.
 */

import { getSchemaType, unwrapJsonSchema } from "../../schema-coerce";
import { XML_NAME_SOURCE } from "../../shared/xml-name";
import {
  RXMLCoercionError,
  RXMLDuplicateStringTagError,
  RXMLParseError,
} from "../errors/types";
import {
  extractJsonContainerProperties,
  fillEmptyContainers,
  readWrappedArrayItems,
} from "../schema/array-items";
import {
  assertSafeXmlObjectKeysDeep,
  coerceDomBySchema,
  domToObject,
  getPropertySchema,
  getStringTypedProperties,
  isStringValueSchema,
  processArrayContent,
  processIndexedTuple,
} from "../schema/coercion";
import { containerType } from "../schema/container-schema";
import { extractRawInner } from "../schema/extraction";
import { readRawStringValue } from "../utils/raw-text";
import {
  detectDuplicateTopLevelStringTags,
  getTopLevelStringProps,
  processItemWrapper,
  shieldStringTagsWithPlaceholders,
  unwrapSyntheticRootXml,
} from "./parse-preprocessing";
import { createPlaceholderRestorer } from "./placeholder-restorer";
import { XMLTokenizer } from "./tokenizer";
import type { ParseOptions, RXMLNode } from "./types";

const DIGIT_KEY_REGEX = /^\d+$/;

function shouldRethrowParseError(
  error: unknown,
  xmlString: string
): error is RXMLParseError {
  if (!(error instanceof RXMLParseError)) {
    return false;
  }
  const isSimple = xmlString.split("<").length < 6;
  return (
    (error.message.includes("Unexpected close tag") && isSimple) ||
    (error.message.includes("Unclosed tag") && isSimple)
  );
}

function extractPartialXmlResults(
  xmlString: string,
  options: ParseOptions
): (RXMLNode | string)[] {
  const partialResults: (RXMLNode | string)[] = [];
  const xmlPattern = new RegExp(`<(${XML_NAME_SOURCE})[^>]*>.*?</\\1>`, "gsu");
  let match = xmlPattern.exec(xmlString);

  while (match !== null) {
    try {
      const [elementXml] = match;
      const tokenizer = new XMLTokenizer(elementXml, options);
      const parsed = tokenizer.parseChildren();
      partialResults.push(...parsed);
    } catch {
      // Ignore parse errors for individual elements
    }
    match = xmlPattern.exec(xmlString);
  }

  return partialResults;
}

function resolvePlaceholderStringValue(
  v: unknown,
  textNodeName: string,
  originalContentMap: Map<string, string>,
  literalLtMarker: string | undefined
): string | undefined {
  if (typeof v === "string" && v.startsWith("__RXML_PLACEHOLDER_")) {
    const original = originalContentMap.get(v);
    return original === undefined
      ? undefined
      : readRawStringValue(original, literalLtMarker);
  }
  if (
    v &&
    typeof v === "object" &&
    Object.hasOwn(v, textNodeName) &&
    typeof (v as Record<string, unknown>)[textNodeName] === "string" &&
    ((v as Record<string, unknown>)[textNodeName] as string).startsWith(
      "__RXML_PLACEHOLDER_"
    )
  ) {
    const original = originalContentMap.get(
      (v as Record<string, unknown>)[textNodeName] as string
    );
    return original === undefined
      ? undefined
      : readRawStringValue(original, literalLtMarker);
  }
  return undefined;
}

function resolveArrayStringProperty(options: {
  key: string;
  onError?: ParseOptions["onError"];
  textNodeName: string;
  throwDup: boolean;
  values: unknown[];
}): string {
  const mapped = options.values.map((item) => {
    if (
      item &&
      typeof item === "object" &&
      Object.hasOwn(item, options.textNodeName)
    ) {
      const textVal = (item as Record<string, unknown>)[options.textNodeName];
      return typeof textVal === "string" ? textVal : String(textVal);
    }
    return typeof item === "string" ? item : String(item);
  });

  if (mapped.length > 1 && options.throwDup) {
    throw new RXMLDuplicateStringTagError(
      `Duplicate string tags for <${options.key}> detected`
    );
  }
  if (mapped.length > 1 && !options.throwDup && options.onError) {
    options.onError(
      `RXML: Duplicate string tags for <${options.key}> detected; using first occurrence.`,
      { tag: options.key, occurrences: mapped.length }
    );
  }

  return mapped[0] ?? "";
}

function unwrapObjectNodeValue(
  obj: Record<string, unknown>,
  propSchema: unknown,
  textNodeName: string
): unknown {
  if (containerType(propSchema) === "array") {
    const items = readWrappedArrayItems(obj, propSchema, textNodeName);
    if (items !== undefined) {
      return items;
    }
  }
  const keys = Object.keys(obj);
  if (keys.length === 1 && keys[0] === "item") {
    return processItemWrapper(obj.item, textNodeName);
  }
  if (keys.length > 0 && keys.every((key) => DIGIT_KEY_REGEX.test(key))) {
    const indices = keys
      .map((keyStr) => Number.parseInt(keyStr, 10))
      .sort((a, b) => a - b);
    const isIndexedTuple =
      indices[0] === 0 && indices.every((indexVal, idx) => indexVal === idx);
    if (isIndexedTuple) {
      return processIndexedTuple(obj, textNodeName);
    }
  }
  return obj;
}

/**
 * Parse XML with schema-aware type coercion.
 */
// biome-ignore lint/complexity/noExcessiveCognitiveComplexity: Schema-aware XML assembly integrates placeholder restoration, duplicate checks, and tuple/item normalization.
export function parse(
  xmlInner: string,
  schema: unknown,
  options: ParseOptions = {}
): Record<string, unknown> {
  const textNodeName = options.textNodeName ?? "#text";
  const throwDup = options.throwOnDuplicateStringTags ?? true;
  const { literalLtMarker } = options;

  const topLevelStringProps = getTopLevelStringProps(schema);
  const deepStringTypedProps = getStringTypedProperties(schema);
  const { values: jsonContainerArgs, xml: actualXmlInner } =
    extractJsonContainerProperties(
      unwrapSyntheticRootXml(xmlInner, schema),
      schema,
      deepStringTypedProps
    );

  const duplicateKeys = detectDuplicateTopLevelStringTags(
    actualXmlInner,
    topLevelStringProps,
    throwDup,
    options.onError
  );

  const { originalContentMap, xmlInnerForParsing } =
    shieldStringTagsWithPlaceholders(
      actualXmlInner,
      deepStringTypedProps,
      options.onError,
      schema
    );

  let parsedNodes: (RXMLNode | string)[];
  try {
    const wrappedXml = `<root>${xmlInnerForParsing}</root>`;
    const tokenizer = new XMLTokenizer(wrappedXml, {
      ...options,
      textNodeName,
    });
    parsedNodes = tokenizer.parseNode().children;
  } catch (cause) {
    // biome-ignore lint/style/useErrorCause: RXML errors carry the original error via their positional cause parameter.
    throw new RXMLParseError("Failed to parse XML", cause);
  }

  const parsedArgs = domToObject(parsedNodes, schema, textNodeName);
  const restorePlaceholdersDeep = createPlaceholderRestorer(
    originalContentMap,
    textNodeName,
    literalLtMarker
  );
  const parsedArgsRestored = restorePlaceholdersDeep(parsedArgs) as Record<
    string,
    unknown
  >;
  const args = Object.create(null) as Record<string, unknown>;

  for (const k of Object.keys(parsedArgsRestored || {})) {
    if (jsonContainerArgs.has(k)) {
      const jsonValue = jsonContainerArgs.get(k);
      assertSafeXmlObjectKeysDeep(jsonValue);
      args[k] = jsonValue;
      continue;
    }
    const v = parsedArgsRestored[k];
    const rawParsed = parsedArgs[k];
    let val: unknown = v;
    const propSchema = getPropertySchema(schema, k);
    const propType = isStringValueSchema(propSchema)
      ? "string"
      : getSchemaType(propSchema);

    if (propType === "string" && duplicateKeys.has(k) && Array.isArray(v)) {
      const firstRaw = Array.isArray(rawParsed) ? rawParsed[0] : undefined;
      const restored = resolvePlaceholderStringValue(
        firstRaw,
        textNodeName,
        originalContentMap,
        literalLtMarker
      );
      args[k] = restored ?? v[0];
      continue;
    }

    if (propType === "string" && !Array.isArray(v)) {
      const restored = resolvePlaceholderStringValue(
        rawParsed,
        textNodeName,
        originalContentMap,
        literalLtMarker
      );
      if (restored !== undefined) {
        args[k] = restored;
        continue;
      }
      const raw = extractRawInner(actualXmlInner, k);
      if (typeof raw === "string") {
        args[k] = readRawStringValue(raw, literalLtMarker);
        continue;
      }
    }

    if (v && typeof v === "object" && Object.hasOwn(v, textNodeName)) {
      val = (v as Record<string, unknown>)[textNodeName];
    }

    if (Array.isArray(v)) {
      if (propType === "string") {
        args[k] = resolveArrayStringProperty({
          key: k,
          onError: options.onError,
          textNodeName,
          throwDup,
          values: v,
        });
        continue;
      }
      val = processArrayContent(v, propSchema, textNodeName);
    } else if (v && typeof v === "object" && !Object.hasOwn(v, textNodeName)) {
      val = unwrapObjectNodeValue(
        v as Record<string, unknown>,
        propSchema,
        textNodeName
      );
    }

    args[k] = typeof val === "string" ? val.trim() : val;
  }

  for (const key of topLevelStringProps) {
    if (!Object.hasOwn(args, key)) {
      const raw = extractRawInner(actualXmlInner, key);
      if (typeof raw === "string") {
        args[key] = readRawStringValue(raw, literalLtMarker);
      }
    }
  }

  for (const [key, value] of jsonContainerArgs) {
    if (!Object.hasOwn(args, key)) {
      assertSafeXmlObjectKeysDeep(value);
      args[key] = value;
    }
  }

  let dataToCoerce = args;
  const keys = Object.keys(args);
  if (keys.length === 1) {
    const [rootKey] = keys;
    const candidate = args[rootKey];
    const unwrapped = unwrapJsonSchema(schema);
    if (
      candidate &&
      typeof candidate === "object" &&
      !Array.isArray(candidate) &&
      unwrapped &&
      typeof unwrapped === "object"
    ) {
      const schemaProps = (unwrapped as Record<string, unknown>).properties as
        | Record<string, unknown>
        | undefined;
      if (schemaProps && !Object.hasOwn(schemaProps, rootKey)) {
        dataToCoerce = candidate as Record<string, unknown>;
      }
    }
  }

  try {
    // Fill empty container elements (`<arr></arr>`, `<obj></obj>`) before
    // coercion so nullable container schemas read them as `[]`/`{}` rather
    // than `null`, then fill again for any nested containers produced during
    // coercion.
    const prefilled = fillEmptyContainers(dataToCoerce, schema) as Record<
      string,
      unknown
    >;
    return fillEmptyContainers(
      coerceDomBySchema(prefilled, schema),
      schema
    ) as Record<string, unknown>;
  } catch (error) {
    // biome-ignore lint/style/useErrorCause: RXML errors carry the original error via their positional cause parameter.
    throw new RXMLCoercionError("Failed to coerce by schema", error);
  }
}

/**
 * Parse XML without schema (similar to TXML's parse function).
 */
export function parseWithoutSchema(
  xmlString: string,
  options: ParseOptions = {}
): (RXMLNode | string)[] {
  try {
    const tokenizer = new XMLTokenizer(xmlString, options);
    return tokenizer.parseChildren();
  } catch (error) {
    if (shouldRethrowParseError(error, xmlString)) {
      // biome-ignore lint/style/useErrorCause: RXML errors carry the original error via their positional cause parameter.
      throw new RXMLParseError(
        error.message,
        error.cause,
        error.line,
        error.column
      );
    }

    if (options.onError) {
      options.onError("Failed to parse XML without schema", { error });
    }

    try {
      const partialResults = extractPartialXmlResults(xmlString, options);
      if (partialResults.length > 0) {
        return partialResults;
      }
    } catch {
      // Fallback failed too
    }

    return [xmlString.trim()];
  }
}

export function parseNode(
  xmlString: string,
  options: ParseOptions = {}
): RXMLNode {
  try {
    const tokenizer = new XMLTokenizer(xmlString, options);
    return tokenizer.parseNode();
  } catch (error) {
    // biome-ignore lint/style/useErrorCause: RXML errors carry the original error via their positional cause parameter.
    throw new RXMLParseError("Failed to parse XML node", error);
  }
}

function buildNodeValue(child: RXMLNode): unknown {
  const kids = simplify(child.children);
  let nodeValue: unknown = kids;

  if (Object.keys(child.attributes).length) {
    if (typeof kids === "string") {
      nodeValue =
        kids === ""
          ? { _attributes: child.attributes }
          : { _attributes: child.attributes, value: kids };
    } else if (typeof kids === "object" && kids !== null) {
      (kids as Record<string, unknown>)._attributes = child.attributes;
      nodeValue = kids;
    } else {
      nodeValue = { _attributes: child.attributes };
    }
  }

  return nodeValue;
}

export function simplify(children: (RXMLNode | string)[]): unknown {
  if (!children.length) {
    return "";
  }

  if (children.length === 1 && typeof children[0] === "string") {
    return children[0];
  }

  const out: Record<string, unknown> = {};

  for (const child of children) {
    if (typeof child !== "object") {
      continue;
    }
    if (!out[child.tagName]) {
      out[child.tagName] = [];
    }
    (out[child.tagName] as unknown[]).push(buildNodeValue(child));
  }

  for (const key of Object.keys(out)) {
    const value = out[key];
    if (Array.isArray(value) && value.length === 1) {
      out[key] = value[0];
    }
  }

  return out;
}

export function filter(
  children: (RXMLNode | string)[],
  filterFn: (
    node: RXMLNode,
    index: number,
    currentDepth: number,
    currentPath: string
  ) => boolean,
  depth = 0,
  path = ""
): RXMLNode[] {
  const out: RXMLNode[] = [];

  for (let i = 0; i < children.length; i += 1) {
    const child = children[i];
    if (typeof child === "object" && filterFn(child, i, depth, path)) {
      out.push(child);
    }
    if (typeof child === "object" && child.children) {
      const childPath = `${path ? `${path}.` : ""}${i}.${child.tagName}`;
      out.push(...filter(child.children, filterFn, depth + 1, childPath));
    }
  }

  return out;
}
