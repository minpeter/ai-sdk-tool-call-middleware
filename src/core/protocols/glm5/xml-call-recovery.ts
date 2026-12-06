import type { LanguageModelV4FunctionTool } from "@ai-sdk/provider";
import { parse as parseRxml } from "../../../rxml";
import { XML_NAME_SOURCE } from "../../../shared/xml-name";
import { toolCallInputHasSchemaAwarePrototypeSensitiveValue } from "../../utils/coercion/tool-call-coercion";
import { getToolInputPropertySchema } from "../../utils/coercion/tool-call-object-schema";
import {
  hasPrototypeSensitiveStructuralKey,
  toolCallTextHasPrototypeSensitiveKey,
} from "../../utils/security/prototype-sensitive-keys";
import type {
  Glm5CallSnapshot,
  ResolvedGlm5ProtocolOptions,
} from "./call-types";
import {
  isPrototypeSensitiveRawArgumentKey,
  resolveArgumentName,
  resolveGlm5ToolName,
} from "./name-resolution";
import { createGlm5Args, safeAssignGlm5Arg } from "./value-parsing";

const MAX_XML_TOOL_NAME_LENGTH = 128;
const XML_BODY_RE = new RegExp(
  `^\\s*(${XML_NAME_SOURCE})\\s*(<[\\s\\S]*>)\\s*$`,
  "u"
);
const XML_OPEN_TAG_RE = new RegExp(`^<(${XML_NAME_SOURCE})(\\s*\\/?)>`, "u");
const WHITESPACE_CHAR_RE = /\s/;

function skipWhitespace(text: string, from: number): number {
  let cursor = from;
  while (cursor < text.length && WHITESPACE_CHAR_RE.test(text[cursor] ?? "")) {
    cursor += 1;
  }
  return cursor;
}

function matchCloseTagAt(
  xml: string,
  lt: number,
  closeToken: string
): number | null {
  if (!xml.startsWith(closeToken, lt)) {
    return null;
  }
  const after = lt + closeToken.length;
  const gt = xml.indexOf(">", after);
  if (gt === -1 || xml.slice(after, gt).trim().length > 0) {
    return null;
  }
  return gt + 1;
}

function matchNestedOpenTagAt(
  xml: string,
  lt: number,
  openToken: string
): { end: number; selfClosing: boolean } | null {
  if (!xml.startsWith(openToken, lt)) {
    return null;
  }
  const next = xml[lt + openToken.length] ?? "";
  if (next !== ">" && next !== "/" && !WHITESPACE_CHAR_RE.test(next)) {
    return null;
  }
  const gt = xml.indexOf(">", lt + openToken.length);
  if (gt === -1) {
    return null;
  }
  return {
    end: gt + 1,
    selfClosing: xml
      .slice(lt, gt + 1)
      .trimEnd()
      .endsWith("/>"),
  };
}

function findBalancedClosingTagEnd(
  xml: string,
  from: number,
  tagName: string
): number {
  const openToken = `<${tagName}`;
  const closeToken = `</${tagName}`;
  let depth = 1;
  let cursor = from;

  while (cursor < xml.length) {
    const lt = xml.indexOf("<", cursor);
    if (lt === -1) {
      return -1;
    }
    const closeEnd = matchCloseTagAt(xml, lt, closeToken);
    if (closeEnd !== null) {
      depth -= 1;
      if (depth === 0) {
        return closeEnd;
      }
      cursor = closeEnd;
      continue;
    }
    const openMatch = matchNestedOpenTagAt(xml, lt, openToken);
    if (openMatch) {
      if (!openMatch.selfClosing) {
        depth += 1;
      }
      cursor = openMatch.end;
      continue;
    }
    cursor = lt + 1;
  }

  return -1;
}

function consumeSingleTopLevelXmlArg(options: {
  xmlArgs: string;
  cursor: number;
  schema: unknown;
  recoverNames: boolean;
  seenKeys: Set<string>;
  dummyArgs: Record<string, unknown>;
}): number | null {
  const openMatch = XML_OPEN_TAG_RE.exec(options.xmlArgs.slice(options.cursor));
  if (!openMatch) {
    return null;
  }
  const rawKey = openMatch[1] ?? "";
  if (isPrototypeSensitiveRawArgumentKey(rawKey)) {
    return null;
  }
  const resolvedKey = resolveArgumentName({
    args: options.dummyArgs,
    rawName: rawKey,
    recoverNames: options.recoverNames,
    schema: options.schema,
  });
  if (!resolvedKey || options.seenKeys.has(resolvedKey.value)) {
    return null;
  }
  options.seenKeys.add(resolvedKey.value);
  options.dummyArgs[resolvedKey.value] = true;

  const afterOpen = options.cursor + openMatch[0].length;
  if ((openMatch[2] ?? "").includes("/")) {
    return afterOpen;
  }
  const closeEnd = findBalancedClosingTagEnd(
    options.xmlArgs,
    afterOpen,
    rawKey
  );
  return closeEnd === -1 ? null : closeEnd;
}

function validateTopLevelXmlArguments(options: {
  xmlArgs: string;
  schema: unknown;
  recoverNames: boolean;
}): Set<string> | null {
  const seenKeys = new Set<string>();
  const dummyArgs = createGlm5Args();
  let cursor = skipWhitespace(options.xmlArgs, 0);

  while (cursor < options.xmlArgs.length) {
    const nextCursor = consumeSingleTopLevelXmlArg({
      xmlArgs: options.xmlArgs,
      cursor,
      schema: options.schema,
      recoverNames: options.recoverNames,
      seenKeys,
      dummyArgs,
    });
    if (nextCursor === null) {
      return null;
    }
    cursor = skipWhitespace(options.xmlArgs, nextCursor);
  }

  return seenKeys.size > 0 ? seenKeys : null;
}

function parseRawXmlObject(
  xmlArgs: string,
  schema: unknown
): Record<string, unknown> | null {
  let parsed: unknown;
  try {
    parsed = parseRxml(xmlArgs, schema, { repair: true, noChildNodes: [] });
  } catch {
    return null;
  }
  if (
    !parsed ||
    typeof parsed !== "object" ||
    Array.isArray(parsed) ||
    hasPrototypeSensitiveStructuralKey(parsed)
  ) {
    return null;
  }
  return parsed as Record<string, unknown>;
}

function assignParsedXmlEntries(options: {
  parsed: Record<string, unknown>;
  schema: unknown;
  recoverNames: boolean;
  recoveries: string[];
}): Record<string, unknown> | null {
  const args = createGlm5Args();
  for (const [rawKey, value] of Object.entries(options.parsed)) {
    if (isPrototypeSensitiveRawArgumentKey(rawKey)) {
      return null;
    }
    const resolvedKey = resolveArgumentName({
      args,
      rawName: rawKey,
      recoverNames: options.recoverNames,
      schema: options.schema,
    });
    if (!resolvedKey) {
      return null;
    }
    if (resolvedKey.recovered) {
      options.recoveries.push("recovered-argument-key");
    }
    const propertySchema = getToolInputPropertySchema(
      options.schema,
      resolvedKey.value,
      args
    );
    if (
      toolCallInputHasSchemaAwarePrototypeSensitiveValue(value, propertySchema)
    ) {
      return null;
    }
    if (
      !safeAssignGlm5Arg(args, resolvedKey.value, value, options.recoveries)
    ) {
      return null;
    }
  }
  return args;
}

/**
 * Recovers a closed GLM-5.2 call whose arguments were emitted as
 * schema-property XML tags directly after the declared tool name
 * (`<tool_call>get_weather<city>Seoul</city><unit>celsius</unit></tool_call>`),
 * observed live on Codestral under the GLM-5 prompt.
 *
 * Only runs for declared tools on complete bodies without `<arg_key>` tags,
 * rejects unknown/duplicate/prototype-sensitive tags and stray prose, and
 * delegates typed coercion to `rxml`.
 */
export function parseXmlFallbackGlm5CallBody(options: {
  body: string;
  protocolOptions: ResolvedGlm5ProtocolOptions;
  tools: LanguageModelV4FunctionTool[];
}): Glm5CallSnapshot | null {
  const match = XML_BODY_RE.exec(options.body);
  if (!match) {
    return null;
  }
  const rawToolName = match[1] ?? "";
  if (Array.from(rawToolName).length > MAX_XML_TOOL_NAME_LENGTH) {
    return null;
  }
  const xmlArgs = match[2] ?? "";
  const resolvedName = resolveGlm5ToolName(
    rawToolName,
    options.tools,
    options.protocolOptions
  );
  if (!resolvedName || toolCallTextHasPrototypeSensitiveKey(xmlArgs)) {
    return null;
  }

  const schema = options.tools.find(
    (tool) => tool.name === resolvedName.value
  )?.inputSchema;
  const seenKeys = validateTopLevelXmlArguments({
    xmlArgs,
    schema,
    recoverNames: options.protocolOptions.recoverNames,
  });
  if (!seenKeys) {
    return null;
  }

  const parsed = parseRawXmlObject(xmlArgs, schema);
  if (!parsed) {
    return null;
  }

  const recoveries: string[] = [
    "recovered-xml-arguments-body",
    ...(resolvedName.recovered ? ["recovered-tool-name"] : []),
  ];
  const args = assignParsedXmlEntries({
    parsed,
    schema,
    recoverNames: options.protocolOptions.recoverNames,
    recoveries,
  });
  if (!args || Object.keys(args).length !== seenKeys.size) {
    return null;
  }

  return {
    args,
    hasPartialValue: false,
    rawToolName,
    recoveries: Array.from(new Set(recoveries)),
    toolName: resolvedName.value,
  };
}
