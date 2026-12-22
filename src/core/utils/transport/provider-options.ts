import type {
  LanguageModelV4FunctionTool,
  SharedV4ProviderOptions,
  SharedV4Warning,
} from "@ai-sdk/provider";
import type { ToolCallValidationMode } from "../coercion/tool-call-validator";
import type { ToolCallMiddlewareDebugSummary } from "../diagnostics/debug-summary";
import type { OnErrorFn } from "../diagnostics/on-error";
import { extractOnErrorOption } from "../diagnostics/on-error";
import type {
  DecodeOriginalToolsOptions,
  EncodedOriginalTool,
} from "./original-tools-cache";
import {
  decodeOriginalTools as decodeOriginalToolsImpl,
  encodeOriginalTools as encodeOriginalToolsImpl,
  lookupCachedDecodedOriginalTools,
} from "./original-tools-cache";

export type { ToolCallMiddlewareDebugSummary } from "../diagnostics/debug-summary";

export type ToolCallMiddlewareMode = "auto" | "force" | "bypass";

/**
 * Caller-facing configuration supplied via `providerOptions.toolCallMiddleware`.
 */
export interface ToolCallMiddlewareUserOptions {
  /** @internal */
  _internal?: ToolCallMiddlewareInternalState;
  debugSummary?: ToolCallMiddlewareDebugSummary;
  emitRawToolCallTextOnError?: boolean;
  /**
   * Override middleware activation for this call:
   * - `"auto"` (default): follow middleware-level `activation` strategy.
   * - `"force"`: always activate prompt-based tool-call middleware.
   * - `"bypass"`: skip middleware prompt transformation and output parsing.
   */
  mode?: ToolCallMiddlewareMode;
  onError?: OnErrorFn;
  /**
   * Optional runtime source-contract validation for parsed tool calls:
   * - `"off"` (default): preserve existing coercion-only behavior.
   * - `"warn"`: validate parsed tool calls against their source `inputSchema`,
   *   reporting issues via `onError` while still emitting the tool call.
   * - `"reject"`: validate parsed tool calls against their source `inputSchema`,
   *   reporting issues via `onError` and dropping invalid tool calls before execution.
   */
  validateToolCalls?: ToolCallValidationMode;
}

/**
 * Internal middleware transport state written by `transformParams` and consumed
 * by `wrapGenerate` / `wrapStream`. Isolated under `_internal` so user options
 * and internal pipeline metadata never share the same key space.
 *
 * @internal
 */
export interface ToolCallMiddlewareInternalState {
  bypassed?: boolean;
  droppedProviderTools?: string[];
  originalTools?: EncodedOriginalTool[];
  toolChoice?: { type: string; toolName?: string };
}

export interface ToolCallMiddlewareProviderOptions {
  toolCallMiddleware?: ToolCallMiddlewareUserOptions;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

export function getToolCallMiddlewareOptions(
  providerOptions?: unknown
): Record<string, unknown> {
  if (!isRecord(providerOptions)) {
    return {};
  }

  const { toolCallMiddleware } = providerOptions;
  if (!isRecord(toolCallMiddleware)) {
    return {};
  }

  return toolCallMiddleware;
}

/** @internal */
export function getToolCallMiddlewareMode(
  providerOptions?: unknown
): ToolCallMiddlewareMode | undefined {
  const { mode } = getToolCallMiddlewareOptions(providerOptions);
  if (mode === "auto" || mode === "force" || mode === "bypass") {
    return mode;
  }
  return undefined;
}

/** @internal */
export function getToolCallValidationMode(
  providerOptions?: unknown
): ToolCallValidationMode {
  const { validateToolCalls } = getToolCallMiddlewareOptions(providerOptions);
  if (validateToolCalls === "warn" || validateToolCalls === "reject") {
    return validateToolCalls;
  }
  return "off";
}

/** @internal */
export function extractToolCallParserOptions(providerOptions?: unknown): {
  emitRawToolCallTextOnError?: boolean;
  onError?: OnErrorFn;
} {
  const middlewareOptions = getToolCallMiddlewareOptions(providerOptions);
  const onErrorOptions = extractOnErrorOption(providerOptions);
  const parserOptions: {
    emitRawToolCallTextOnError?: boolean;
    onError?: OnErrorFn;
  } = {};

  if (onErrorOptions?.onError) {
    parserOptions.onError = onErrorOptions.onError;
  }
  if (typeof middlewareOptions.emitRawToolCallTextOnError === "boolean") {
    parserOptions.emitRawToolCallTextOnError =
      middlewareOptions.emitRawToolCallTextOnError;
  }

  return parserOptions;
}

/** @internal */
export function stripToolCallMiddlewareProviderOptions<
  T extends { providerOptions?: unknown },
>(params: T): T {
  if (!isRecord(params.providerOptions)) {
    return params;
  }
  if (!Object.hasOwn(params.providerOptions, "toolCallMiddleware")) {
    return params;
  }

  const { toolCallMiddleware: _removed, ...restProviderOptions } =
    params.providerOptions;

  return {
    ...params,
    providerOptions:
      Object.keys(restProviderOptions).length > 0
        ? restProviderOptions
        : undefined,
  };
}

/** @internal */
export function getMiddlewareInternalState(
  providerOptions?: unknown
): ToolCallMiddlewareInternalState {
  const middlewareOptions = getToolCallMiddlewareOptions(providerOptions);
  const internal = middlewareOptions._internal;
  if (!isRecord(internal)) {
    return {};
  }
  return internal as ToolCallMiddlewareInternalState;
}

export function mergeToolCallMiddlewareOptions(
  providerOptions: unknown,
  overrides: Record<string, unknown>
): SharedV4ProviderOptions {
  return {
    ...(isRecord(providerOptions) ? providerOptions : {}),
    toolCallMiddleware: {
      ...getToolCallMiddlewareOptions(providerOptions),
      ...overrides,
    },
  } as SharedV4ProviderOptions;
}

/**
 * Replace `_internal` wholesale for the current request so stale internal
 * metadata from an earlier step or reused `providerOptions` never leaks across
 * requests.
 *
 * @internal
 */
export function setMiddlewareInternalState(
  providerOptions: unknown,
  state: ToolCallMiddlewareInternalState
): SharedV4ProviderOptions {
  return mergeToolCallMiddlewareOptions(providerOptions, {
    _internal: { ...state },
  });
}

/** @internal */
export function mergeMiddlewareInternalState(
  providerOptions: unknown,
  overrides: Partial<ToolCallMiddlewareInternalState>
): SharedV4ProviderOptions {
  return mergeToolCallMiddlewareOptions(providerOptions, {
    _internal: {
      ...getMiddlewareInternalState(providerOptions),
      ...overrides,
    },
  });
}

/**
 * Names of provider tools dropped by `transformParams`, read from
 * middleware-produced `providerOptions` so wrap handlers can surface warnings.
 */
export function getDroppedProviderTools(providerOptions: unknown): string[] {
  const dropped = getMiddlewareInternalState(providerOptions)
    .droppedProviderTools as unknown;
  if (!Array.isArray(dropped)) {
    return [];
  }
  return dropped.filter((name): name is string => typeof name === "string");
}

/**
 * Prompt-based tool calling can only express function tools; provider tools
 * are dropped in transformParams and surfaced as spec warnings by wrap handlers.
 *
 * @internal
 */
export function createDroppedProviderToolWarnings(
  providerOptions: unknown
): SharedV4Warning[] {
  return getDroppedProviderTools(providerOptions).map(
    (name): SharedV4Warning => ({
      type: "unsupported",
      feature: `provider tool ${name}`,
      details:
        "Prompt-based tool-call middleware only supports function tools; the provider tool was removed from the request.",
    })
  );
}

/** @internal */
export function getToolChoiceExpectedToolName(
  providerOptions: unknown
): string | undefined {
  const { toolChoice } = getMiddlewareInternalState(providerOptions);
  return typeof toolChoice?.toolName === "string"
    ? toolChoice.toolName
    : undefined;
}

export function encodeOriginalTools(
  tools: LanguageModelV4FunctionTool[] | undefined
): Array<{ name: string; inputSchema: string }> {
  return encodeOriginalToolsImpl(tools);
}

export function decodeOriginalTools(
  originalTools: EncodedOriginalTool[] | undefined,
  options?: DecodeOriginalToolsOptions
): LanguageModelV4FunctionTool[] {
  return decodeOriginalToolsImpl(originalTools, options);
}

export const originalToolsSchema = {
  encode: encodeOriginalTools,
  decode: decodeOriginalTools,
};

/** @internal */
export function decodeOriginalToolsForMiddleware(
  providerOptions: ToolCallMiddlewareProviderOptions | undefined,
  options?: DecodeOriginalToolsOptions
): LanguageModelV4FunctionTool[] {
  return lookupCachedDecodedOriginalTools(
    getMiddlewareInternalState(providerOptions).originalTools,
    options
  );
}

/**
 * Decode original function tool schemas from `transformParams`-produced
 * `providerOptions` into fresh, caller-mutable tool objects.
 */
export function decodeOriginalToolsFromProviderOptions(
  providerOptions: ToolCallMiddlewareProviderOptions | undefined,
  options?: DecodeOriginalToolsOptions
): LanguageModelV4FunctionTool[] {
  return decodeOriginalTools(
    getMiddlewareInternalState(providerOptions).originalTools,
    options
  );
}

export function extractToolNamesFromOriginalTools(
  originalTools:
    | Array<{
        name: string;
        inputSchema: string; // stringified JSONSchema7
      }>
    | undefined
): string[] {
  return originalTools?.map((t) => t.name) || [];
}

/**
 * Returns true when `transformParams`-produced `providerOptions` mark an
 * active forced `toolChoice` (`"tool"` or `"required"`).
 */
export function isToolChoiceActive(params: {
  providerOptions?: ToolCallMiddlewareProviderOptions;
}): boolean {
  const { toolChoice } = getMiddlewareInternalState(params.providerOptions);
  return !!(
    toolChoice &&
    typeof toolChoice === "object" &&
    (toolChoice.type === "tool" || toolChoice.type === "required")
  );
}

/**
 * Returns true when `transformParams`-produced `providerOptions` mark
 * `toolChoice: "none"`.
 */
export function isToolChoiceNone(params: {
  providerOptions?: ToolCallMiddlewareProviderOptions;
}): boolean {
  return (
    getMiddlewareInternalState(params.providerOptions).toolChoice?.type ===
    "none"
  );
}

/**
 * Returns true when `transformParams`-produced `providerOptions` mark the
 * request as bypassed (native provider pass-through).
 */
export function isMiddlewareBypassed(params: {
  providerOptions?: ToolCallMiddlewareProviderOptions;
}): boolean {
  return getMiddlewareInternalState(params.providerOptions).bypassed === true;
}
