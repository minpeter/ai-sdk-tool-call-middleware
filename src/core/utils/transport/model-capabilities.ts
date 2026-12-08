import type { LanguageModelV4 } from "@ai-sdk/provider";
import type { ToolCallMiddlewareProviderOptions } from "./provider-options";
import {
  getMiddlewareInternalState,
  getToolCallMiddlewareMode,
} from "./provider-options";

/**
 * Structural mirror of `@ai-sdk/provider`'s `ModelCapability` (added in
 * `@ai-sdk/provider@4.0.x`), kept local so emitted declarations type-check
 * against the `@ai-sdk/provider@^4.0.0` peer-dependency floor.
 */
export type ModelCapabilityValue =
  | boolean
  | "unknown"
  | { readonly condition: string };

export interface LanguageModelCapabilityDetails {
  readonly inputs?: {
    readonly audio?: ModelCapabilityValue;
    readonly file?: ModelCapabilityValue;
    readonly image?: ModelCapabilityValue;
    readonly pdf?: ModelCapabilityValue;
    readonly video?: ModelCapabilityValue;
  };
  readonly objectGeneration?: ModelCapabilityValue;
  readonly structuredOutput?: {
    readonly jsonSchema?: ModelCapabilityValue;
    readonly native?: ModelCapabilityValue;
  };
  readonly tools?: {
    readonly streaming?: ModelCapabilityValue;
    readonly usage?: ModelCapabilityValue;
  };
}

export interface ModelCapabilityEndpointEntry {
  readonly capabilities?: LanguageModelCapabilityDetails | object;
  readonly operation: string;
}

/**
 * Structural mirror of the catalog object returned by Vercel AI SDK provider
 * capability lookups such as `openaiModelCapabilities(modelId)`,
 * `anthropicModelCapabilities(modelId)`, `googleModelCapabilities(modelId)`,
 * and `@ai-sdk/provider-utils`'s `getModelCapabilities(...)`.
 */
export interface ProviderModelCapabilities {
  readonly endpoints: Readonly<
    Record<string, ModelCapabilityEndpointEntry | undefined>
  >;
  readonly modelId: string;
  readonly provider: string;
}

export type ModelIdentity = Pick<LanguageModelV4, "modelId" | "provider">;

/**
 * Synchronous capability lookup function compatible with Vercel AI SDK
 * `<provider>ModelCapabilities(modelId)` exports as well as custom multi-provider
 * resolvers that also inspect `model`.
 */
export type ModelCapabilityLookup = (
  modelId: string,
  model?: ModelIdentity
) => ProviderModelCapabilities | undefined;

export type ModelCapabilityInput =
  | ProviderModelCapabilities
  | ModelCapabilityLookup
  | readonly ModelCapabilityLookup[]
  | undefined;

export interface ResolveModelCapabilitiesOptions {
  /**
   * Explicit endpoint name (e.g. `"chat"`, `"responses"`, `"messages"`,
   * `"generateContent"`, `"completion"`) overriding inference from
   * `model.provider`.
   */
  readonly endpoint?: string;
}

export type NativeToolFallback = "activate" | "bypass";

/**
 * Orthogonal Design Parameter controlling whether the middleware activates or
 * passes through to the underlying model's native tool calling.
 */
export type ToolActivationStrategy =
  | {
      readonly mode: "always";
    }
  | {
      /**
       * Bypass the middleware when resolved language capabilities explicitly
       * declare native tool calling (`tools.usage === true`); activate when
       * `tools.usage === false`. Both generate and stream calls gate on
       * `tools.usage` (`tools.streaming` is not separately gated).
       */
      readonly mode: "auto";
      readonly capabilities: ModelCapabilityInput;
      readonly endpoint?: string;
      /**
       * Behavior when native tool-calling support cannot be determined
       * (`undefined`, `"unknown"`, `{ condition }`, unlisted model, or
       * ambiguous endpoint). Defaults to `"activate"`.
       */
      readonly onUnknown?: NativeToolFallback;
    };

const ENDPOINT_PROVIDER_SUFFIX_ALIASES: Readonly<Record<string, string>> = {
  "generative-ai": "generateContent",
  "generative-ai.interactions": "interactions",
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function isProviderModelCapabilities(
  value: unknown
): value is ProviderModelCapabilities {
  return (
    isRecord(value) &&
    typeof value.provider === "string" &&
    typeof value.modelId === "string" &&
    isRecord(value.endpoints)
  );
}

function isLanguageEndpointEntry(
  entry: unknown
): entry is ModelCapabilityEndpointEntry & {
  readonly capabilities: LanguageModelCapabilityDetails;
} {
  return (
    isRecord(entry) &&
    entry.operation === "language" &&
    isRecord(entry.capabilities)
  );
}

function isMatchingProvider(
  capabilityProvider: string,
  modelProvider: string | undefined
): boolean {
  if (!modelProvider) {
    return true;
  }
  if (!capabilityProvider) {
    return false;
  }
  return (
    modelProvider === capabilityProvider ||
    modelProvider.startsWith(`${capabilityProvider}.`)
  );
}

function getLanguageEndpointByName(
  endpoints: Readonly<Record<string, unknown>>,
  name: string
): LanguageModelCapabilityDetails | undefined {
  if (!Object.hasOwn(endpoints, name)) {
    return undefined;
  }
  const entry = endpoints[name];
  return isLanguageEndpointEntry(entry) ? entry.capabilities : undefined;
}

function extractEndpointSuffix(
  capabilityProvider: string,
  modelProvider: string | undefined
): string | undefined {
  if (!modelProvider || modelProvider === capabilityProvider) {
    return undefined;
  }
  if (
    capabilityProvider.length > 0 &&
    modelProvider.startsWith(`${capabilityProvider}.`)
  ) {
    const suffix = modelProvider.slice(capabilityProvider.length + 1);
    return suffix.length > 0 ? suffix : undefined;
  }
  return undefined;
}

function getSingleLanguageEndpoint(
  endpoints: Readonly<Record<string, unknown>>
): LanguageModelCapabilityDetails | undefined {
  let matched: LanguageModelCapabilityDetails | undefined;
  for (const key of Object.keys(endpoints)) {
    const entry = endpoints[key];
    if (!isLanguageEndpointEntry(entry)) {
      continue;
    }
    if (matched !== undefined) {
      return undefined;
    }
    matched = entry.capabilities;
  }
  return matched;
}

function selectLanguageEndpoint(
  result: ProviderModelCapabilities,
  modelProvider: string | undefined,
  explicitEndpoint: string | undefined
): LanguageModelCapabilityDetails | undefined {
  const endpoints = result.endpoints as Readonly<Record<string, unknown>>;

  if (typeof explicitEndpoint === "string" && explicitEndpoint.length > 0) {
    return getLanguageEndpointByName(endpoints, explicitEndpoint);
  }

  const suffix = extractEndpointSuffix(result.provider, modelProvider);
  if (suffix) {
    const exactMatch = getLanguageEndpointByName(endpoints, suffix);
    if (exactMatch) {
      return exactMatch;
    }

    if (Object.hasOwn(ENDPOINT_PROVIDER_SUFFIX_ALIASES, suffix)) {
      const aliasTarget = ENDPOINT_PROVIDER_SUFFIX_ALIASES[suffix];
      const aliasMatch = getLanguageEndpointByName(endpoints, aliasTarget);
      if (aliasMatch) {
        return aliasMatch;
      }
    }

    // `getModelCapabilities` uses `"language"` as its default endpoint key when
    // a provider omits custom endpoint renames. Only match single-segment
    // endpoint suffixes (e.g. `bedrock.converse`) so multi-segment
    // sub-providers (e.g. `bedrock.proxy.chat`) fail closed.
    if (!suffix.includes(".")) {
      const defaultLanguageMatch = getLanguageEndpointByName(
        endpoints,
        "language"
      );
      if (defaultLanguageMatch) {
        return defaultLanguageMatch;
      }
    }

    // Do not fall back to another named endpoint when the model explicitly
    // targets a different endpoint (e.g. `togetherai.completion` vs `chat`).
    if (suffix !== "language") {
      return undefined;
    }
  }

  return getSingleLanguageEndpoint(endpoints);
}

function invokeCapabilityLookup(
  lookup: ModelCapabilityLookup,
  model: ModelIdentity
): ProviderModelCapabilities | undefined {
  const result = lookup(model.modelId, model);
  if (!isProviderModelCapabilities(result)) {
    return undefined;
  }
  return isMatchingProvider(result.provider, model.provider)
    ? result
    : undefined;
}

function matchesStaticCapabilitiesModel(
  capabilities: ProviderModelCapabilities,
  model: ModelIdentity | undefined
): boolean {
  if (!model) {
    return true;
  }
  if (!isMatchingProvider(capabilities.provider, model.provider)) {
    return false;
  }
  return !model.modelId || capabilities.modelId === model.modelId;
}

function providerMatchRank(
  capabilityProvider: string,
  modelProvider: string | undefined
): number {
  if (!modelProvider) {
    return 0;
  }
  if (capabilityProvider === modelProvider) {
    return Number.MAX_SAFE_INTEGER;
  }
  return capabilityProvider.length;
}

function resolveLanguageCapabilitiesFromArray(
  lookups: readonly ModelCapabilityLookup[],
  model: ModelIdentity | undefined,
  explicitEndpoint: string | undefined
): LanguageModelCapabilityDetails | undefined {
  if (!model?.modelId) {
    return undefined;
  }

  let bestCapabilities: LanguageModelCapabilityDetails | undefined;
  let bestMatchedRank = -1;

  for (const lookup of lookups) {
    if (typeof lookup !== "function") {
      continue;
    }
    const candidate = invokeCapabilityLookup(lookup, model);
    if (!candidate) {
      continue;
    }
    const rank = providerMatchRank(candidate.provider, model.provider);
    if (rank < bestMatchedRank) {
      continue;
    }
    const endpointCapabilities = selectLanguageEndpoint(
      candidate,
      model.provider,
      explicitEndpoint
    );
    if (rank > bestMatchedRank) {
      bestMatchedRank = rank;
      bestCapabilities = endpointCapabilities;
    } else if (bestCapabilities === undefined && endpointCapabilities) {
      bestCapabilities = endpointCapabilities;
    }
  }

  return bestCapabilities;
}

function resolveSingleProviderCapabilities(
  capabilities: Exclude<
    ModelCapabilityInput,
    readonly ModelCapabilityLookup[] | undefined
  >,
  model: ModelIdentity | undefined
): ProviderModelCapabilities | undefined {
  if (typeof capabilities === "function") {
    return model?.modelId
      ? invokeCapabilityLookup(capabilities, model)
      : undefined;
  }
  if (!isProviderModelCapabilities(capabilities)) {
    return undefined;
  }
  return matchesStaticCapabilitiesModel(capabilities, model)
    ? capabilities
    : undefined;
}

function isLookupArray(
  value: ModelCapabilityInput
): value is readonly ModelCapabilityLookup[] {
  return Array.isArray(value);
}

/**
 * Resolve the language-model capability section from a Vercel AI SDK capability
 * object or lookup function(s), selecting the matching endpoint for `model`.
 */
export function resolveLanguageModelCapabilities(
  capabilities: ModelCapabilityInput,
  model?: ModelIdentity,
  options?: ResolveModelCapabilitiesOptions
): LanguageModelCapabilityDetails | undefined {
  if (!capabilities) {
    return undefined;
  }

  if (isLookupArray(capabilities)) {
    return resolveLanguageCapabilitiesFromArray(
      capabilities,
      model,
      options?.endpoint
    );
  }

  const resolved = resolveSingleProviderCapabilities(capabilities, model);
  if (!resolved) {
    return undefined;
  }
  return selectLanguageEndpoint(resolved, model?.provider, options?.endpoint);
}

/**
 * Determine whether a model explicitly supports native tool calling
 * (`tools.usage === true`), explicitly does not (`tools.usage === false`), or
 * has unknown/conditional/unlisted support (`undefined`).
 */
export function supportsNativeToolCalling(
  capabilities: ModelCapabilityInput,
  model?: ModelIdentity,
  options?: ResolveModelCapabilitiesOptions
): boolean | undefined {
  const language = resolveLanguageModelCapabilities(
    capabilities,
    model,
    options
  );
  const usage = language?.tools?.usage;
  return typeof usage === "boolean" ? usage : undefined;
}

/**
 * Project Vercel AI SDK language-model input capabilities into
 * `ToolResponseMediaCapabilities` for `mediaStrategy: { mode: "auto", capabilities }`.
 *
 * Only explicit `true` declarations enable raw media passthrough; `"unknown"`,
 * `{ condition }`, `false`, and omitted fields remain disabled.
 */
export function toToolResponseMediaCapabilities(
  capabilities: ModelCapabilityInput,
  model?: ModelIdentity,
  options?: ResolveModelCapabilitiesOptions
): {
  audio?: boolean;
  file?: boolean;
  image?: boolean;
  video?: boolean;
} {
  const inputs = resolveLanguageModelCapabilities(
    capabilities,
    model,
    options
  )?.inputs;
  if (!inputs) {
    return {};
  }

  const result: {
    audio?: boolean;
    file?: boolean;
    image?: boolean;
    video?: boolean;
  } = {};

  if (inputs.image !== undefined) {
    result.image = inputs.image === true;
  }
  if (inputs.audio !== undefined) {
    result.audio = inputs.audio === true;
  }
  if (inputs.video !== undefined) {
    result.video = inputs.video === true;
  }
  if (inputs.file !== undefined) {
    result.file = inputs.file === true;
  } else if (inputs.pdf !== undefined) {
    result.file = inputs.pdf === true;
  }

  return result;
}

function shouldBypassByActivation(
  activation: ToolActivationStrategy | undefined,
  model: ModelIdentity | undefined
): boolean {
  if (!activation || activation.mode === "always") {
    return false;
  }

  const nativeSupport = supportsNativeToolCalling(
    activation.capabilities,
    model,
    { endpoint: activation.endpoint }
  );
  if (nativeSupport === true) {
    return true;
  }
  if (nativeSupport === false) {
    return false;
  }
  return (activation.onUnknown ?? "activate") === "bypass";
}

/** @internal */
export function shouldBypassToolMiddleware({
  activation,
  model,
  providerOptions,
}: {
  activation?: ToolActivationStrategy;
  model?: ModelIdentity;
  providerOptions?: unknown;
}): boolean {
  const explicitMode = getToolCallMiddlewareMode(providerOptions);
  if (explicitMode === "bypass") {
    return true;
  }
  if (explicitMode === "force") {
    return false;
  }

  return shouldBypassByActivation(activation, model);
}

/** @internal */
export function resolveMiddlewareBypass({
  activation,
  model,
  providerOptions,
}: {
  activation?: ToolActivationStrategy;
  model?: ModelIdentity;
  providerOptions?: ToolCallMiddlewareProviderOptions;
}): boolean {
  const explicitMode = getToolCallMiddlewareMode(providerOptions);
  if (explicitMode === "bypass") {
    return true;
  }
  if (explicitMode === "force") {
    return false;
  }

  const internal = getMiddlewareInternalState(providerOptions);
  if (internal.bypassed === true) {
    return true;
  }
  // Honor an active decision already recorded by `transformParams` so dynamic
  // capability lookups are not re-evaluated mid-request.
  if (
    internal.originalTools !== undefined ||
    internal.toolChoice !== undefined
  ) {
    return false;
  }

  return shouldBypassByActivation(activation, model);
}
