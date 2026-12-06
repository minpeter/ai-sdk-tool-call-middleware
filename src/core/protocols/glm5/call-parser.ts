import type { LanguageModelV4FunctionTool } from "@ai-sdk/provider";
import { getToolInputPropertyNames } from "../../utils/coercion/tool-call-object-schema";
import type {
  Glm5CallSnapshot,
  ResolvedGlm5ProtocolOptions,
} from "./call-types";
import { MAX_GLM5_CALL_BODY_LENGTH } from "./call-types";
import { hasNestedDeclaredGlm5ToolCall } from "./call-validation";
import {
  appendJsonFallbackGlm5Args,
  parseJsonGlm5CallBody,
} from "./json-call-recovery";
import { resolveGlm5ToolName } from "./name-resolution";
import { extractRawGlm5ToolName, scanGlm5StructuralTags } from "./tag-scanning";
import { parseGlm5TaggedArguments } from "./tagged-arguments";
import { createGlm5Args } from "./value-parsing";
import { parseXmlFallbackGlm5CallBody } from "./xml-call-recovery";

interface Glm5CallBodyOptions {
  /**
   * Keep a structurally valid call whose name matches no declared tool, with
   * schema-less arguments, so the AI SDK can report it (NoSuchToolError) and
   * the model can recover. Only used once a call is closed.
   */
  allowUndeclaredTool?: boolean;
  body: string;
  /**
   * The body ends at the call's `</tool_call>`. Defaults to `complete`; a
   * final parse of a call that was never closed passes false.
   */
  closedBody?: boolean;
  complete: boolean;
  protocolOptions: ResolvedGlm5ProtocolOptions;
  tools: LanguageModelV4FunctionTool[];
}

const UNDECLARED_TOOL_NAME_RE = /^[A-Za-z_][\w.:-]{0,127}$/;
const UNDECLARED_TOOL_RECOVERY = "undeclared-tool-name";
// Same tolerance as the nested-call checks in call-validation/segment-selection.
const NESTED_TOOL_CALL_OPEN_RE = /<\s*tool_call\s*>/i;

function isRejectedGlm5Call(options: Glm5CallBodyOptions): boolean {
  return (
    options.body.length > MAX_GLM5_CALL_BODY_LENGTH ||
    hasNestedDeclaredGlm5ToolCall(options)
  );
}

/** `__proto__`, `constructor`, `toString`, ... would resolve to inherited members
 * in a consumer that looks tools up by plain property access. */
function isPrototypeSensitiveToolName(name: string): boolean {
  return name === "prototype" || name in Object.prototype;
}

/** An undeclared call is only surfaced exactly as written: any repair (a
 * missing `</arg_key>` or `</arg_value>`, a JSON arguments body, ...) means it
 * was not a well-formed call, so it fails closed like any other unknown name. */
function isRepairedUndeclaredCall(
  resolution: { undeclared: boolean },
  recoveries: string[]
): boolean {
  return (
    resolution.undeclared &&
    recoveries.some((code) => code !== UNDECLARED_TOOL_RECOVERY)
  );
}

/** The tool name to use and the recovery codes that choosing it implies. */
function resolveCallName(
  rawName: string,
  options: Glm5CallBodyOptions
): { recoveries: string[]; toolName: string; undeclared: boolean } | null {
  const declared = resolveGlm5ToolName(
    rawName,
    options.tools,
    options.protocolOptions
  );
  if (declared) {
    return {
      recoveries: declared.recovered ? ["recovered-tool-name"] : [],
      toolName: declared.value,
      undeclared: false,
    };
  }
  if (
    options.allowUndeclaredTool === true &&
    options.complete &&
    UNDECLARED_TOOL_NAME_RE.test(rawName) &&
    !isPrototypeSensitiveToolName(rawName) &&
    // Nothing to resolve against: any nested call is structurally ambiguous.
    !NESTED_TOOL_CALL_OPEN_RE.test(options.body)
  ) {
    return {
      recoveries: [UNDECLARED_TOOL_RECOVERY],
      toolName: rawName,
      undeclared: true,
    };
  }
  return null;
}

function endsAtToolCallClose(options: Glm5CallBodyOptions): boolean {
  return options.closedBody ?? options.complete;
}

function resolveTaglessGlm5Arguments(options: {
  args: Record<string, unknown>;
  argsStart: number;
  callOptions: Glm5CallBodyOptions;
  recoveries: string[];
  schema: unknown;
}):
  | { kind: "continue"; consumedUntil: number }
  | { kind: "snapshot"; snapshot: Glm5CallSnapshot | null } {
  const { callOptions } = options;
  const hasTrailingBody =
    callOptions.body.slice(options.argsStart).trim().length > 0;
  if (!callOptions.complete) {
    return hasTrailingBody
      ? { kind: "snapshot", snapshot: null }
      : { kind: "continue", consumedUntil: options.argsStart };
  }

  const fallbackResult = appendJsonFallbackGlm5Args({
    args: options.args,
    body: callOptions.body,
    from: options.argsStart,
    recoveries: options.recoveries,
    schema: options.schema,
  });
  if (fallbackResult === "rejected") {
    return { kind: "snapshot", snapshot: null };
  }
  if (fallbackResult === "none" && hasTrailingBody) {
    return {
      kind: "snapshot",
      snapshot: parseXmlFallbackGlm5CallBody(callOptions),
    };
  }
  return { kind: "continue", consumedUntil: callOptions.body.length };
}

export function parseGlm5CallBody(
  options: Glm5CallBodyOptions
): Glm5CallSnapshot | null {
  if (isRejectedGlm5Call(options)) {
    return null;
  }
  if (options.complete) {
    const jsonCall = parseJsonGlm5CallBody(options);
    if (jsonCall) {
      return jsonCall;
    }
  }

  const tags = scanGlm5StructuralTags(options.body);
  if (!tags) {
    return null;
  }
  const extractedName = extractRawGlm5ToolName({
    body: options.body,
    complete: options.complete,
    tags,
  });
  if (!extractedName) {
    return null;
  }
  const resolution = resolveCallName(extractedName.rawName, options);
  if (!resolution) {
    return tags.length === 0 && options.complete
      ? parseXmlFallbackGlm5CallBody(options)
      : null;
  }
  const { toolName } = resolution;

  const tool = options.tools.find((candidate) => candidate.name === toolName);
  const schema = tool?.inputSchema;
  const args = createGlm5Args();
  const recoveries = [...resolution.recoveries];
  const parsedArguments = parseGlm5TaggedArguments({
    args,
    argsStart: extractedName.argsStart,
    body: options.body,
    closedBody: endsAtToolCallClose(options),
    complete: options.complete,
    protocolOptions: options.protocolOptions,
    recoveries,
    schema,
    tags,
  });
  if (!parsedArguments) {
    return null;
  }
  const { hasPartialValue } = parsedArguments;
  let { consumedUntil } = parsedArguments;

  const [onlyTag] = tags;
  const declaredArgumentNames = getToolInputPropertyNames(schema, args);
  if (
    options.complete &&
    tags.length === 1 &&
    onlyTag?.name === "arg_value" &&
    onlyTag.closing &&
    declaredArgumentNames?.size === 0 &&
    options.body.slice(extractedName.argsStart, onlyTag.start).trim().length ===
      0 &&
    options.body.slice(onlyTag.end).trim().length === 0
  ) {
    consumedUntil = options.body.length;
    recoveries.push("recovered-stray-empty-arg-value-close");
  }

  if (tags.length === 0) {
    const tagless = resolveTaglessGlm5Arguments({
      args,
      argsStart: extractedName.argsStart,
      callOptions: options,
      recoveries,
      schema,
    });
    if (tagless.kind === "snapshot") {
      return tagless.snapshot;
    }
    ({ consumedUntil } = tagless);
  }

  if (options.complete && options.body.slice(consumedUntil).trim().length > 0) {
    return null;
  }
  if (isRepairedUndeclaredCall(resolution, recoveries)) {
    return null;
  }

  return {
    args,
    hasPartialValue,
    rawToolName: extractedName.rawName,
    recoveries: Array.from(new Set(recoveries)),
    toolName,
  };
}
