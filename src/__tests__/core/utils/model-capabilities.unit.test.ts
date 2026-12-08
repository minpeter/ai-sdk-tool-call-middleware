import { openai, openaiModelCapabilities } from "@ai-sdk/openai";
import { describe, expect, it } from "vitest";
import { createHermesToolResponseFormatter } from "../../../core/prompts/hermes-prompt";
import type {
  ModelCapabilityLookup,
  ProviderModelCapabilities,
} from "../../../core/utils/transport/model-capabilities";
import {
  resolveLanguageModelCapabilities,
  supportsNativeToolCalling,
  toToolResponseMediaCapabilities,
} from "../../../core/utils/transport/model-capabilities";

const togetheraiLookup: ModelCapabilityLookup = (modelId) => {
  if (modelId === "meta-llama/Meta-Llama-3.1-8B-Instruct-Turbo") {
    return {
      provider: "togetherai",
      modelId,
      endpoints: {
        chat: {
          operation: "language",
          capabilities: {
            inputs: { image: false, audio: false },
            objectGeneration: true,
            tools: { usage: true, streaming: true },
          },
        },
        completion: {
          operation: "language",
          capabilities: {
            inputs: { image: false, audio: false },
            objectGeneration: false,
            tools: { usage: false, streaming: false },
          },
        },
      },
    };
  }
  if (modelId === "chat-only-model") {
    return {
      provider: "togetherai",
      modelId,
      endpoints: {
        chat: {
          operation: "language",
          capabilities: {
            inputs: { image: true, audio: false },
            tools: { usage: true, streaming: true },
          },
        },
      },
    };
  }
};

const googleLookup: ModelCapabilityLookup = (modelId) => {
  if (modelId !== "gemini-2.5-pro") {
    return;
  }
  return {
    provider: "google",
    modelId,
    endpoints: {
      generateContent: {
        operation: "language",
        capabilities: {
          inputs: { image: true, audio: true, video: true, pdf: true },
          objectGeneration: true,
          tools: { usage: true, streaming: true },
        },
      },
      interactions: {
        operation: "language",
        capabilities: {
          inputs: { image: true, audio: false },
          objectGeneration: true,
          tools: { usage: false, streaming: false },
        },
      },
    },
  };
};

const perplexityLookup: ModelCapabilityLookup = (modelId) => {
  if (modelId !== "sonar") {
    return;
  }
  return {
    provider: "perplexity",
    modelId,
    endpoints: {
      agent: {
        operation: "language",
        capabilities: {
          inputs: { image: true, audio: false },
          tools: { usage: false, streaming: false },
        },
      },
      embedding: {
        operation: "embedding",
        capabilities: {
          defaultDimensions: 1024,
        },
      },
    },
  };
};

describe("model-capabilities adapter", () => {
  it("integrates directly with @ai-sdk/openai openaiModelCapabilities at compile time and runtime", () => {
    const lookup: ModelCapabilityLookup = openaiModelCapabilities;
    const responsesModel = openai("gpt-5");
    const chatModel = openai.chat("gpt-4o-mini");

    expect(supportsNativeToolCalling(lookup, responsesModel)).toBe(true);
    expect(supportsNativeToolCalling(lookup, chatModel)).toBe(true);

    const resolvedResponses = resolveLanguageModelCapabilities(
      lookup,
      responsesModel
    );
    expect(resolvedResponses?.tools?.usage).toBe(true);
    expect(resolvedResponses?.inputs?.image).toBe(true);
    expect(resolvedResponses?.inputs?.audio).toBe(false);

    expect(toToolResponseMediaCapabilities(lookup, responsesModel)).toEqual({
      image: true,
      audio: false,
    });

    // Unlisted OpenAI model returns undefined cleanly.
    expect(
      supportsNativeToolCalling(lookup, {
        provider: "openai.responses",
        modelId: "unlisted-model-id",
      })
    ).toBeUndefined();
    expect(
      toToolResponseMediaCapabilities(
        openaiModelCapabilities("unlisted-model-id")
      )
    ).toEqual({});
  });

  it("prevents provider mismatch false positives on OpenAI-compatible proxies", () => {
    const openRouterModel = {
      provider: "openrouter.chat",
      modelId: "gpt-5",
    };
    const openaiCompatibleModel = {
      provider: "openai-compatible.chat",
      modelId: "gpt-5",
    };

    expect(
      supportsNativeToolCalling(openaiModelCapabilities, openRouterModel)
    ).toBeUndefined();
    expect(
      supportsNativeToolCalling(openaiModelCapabilities, openaiCompatibleModel)
    ).toBeUndefined();
  });

  it("resolves multi-endpoint providers accurately and refuses to guess mismatched endpoints", () => {
    const chatModel = {
      provider: "togetherai.chat",
      modelId: "meta-llama/Meta-Llama-3.1-8B-Instruct-Turbo",
    };
    const completionModel = {
      provider: "togetherai.completion",
      modelId: "meta-llama/Meta-Llama-3.1-8B-Instruct-Turbo",
    };

    expect(supportsNativeToolCalling(togetheraiLookup, chatModel)).toBe(true);
    expect(supportsNativeToolCalling(togetheraiLookup, completionModel)).toBe(
      false
    );

    // Explicit `togetherai.completion` must NOT fall back to `chat` when `completion` is absent.
    expect(
      supportsNativeToolCalling(togetheraiLookup, {
        provider: "togetherai.completion",
        modelId: "chat-only-model",
      })
    ).toBeUndefined();

    // Ambiguous multi-endpoint pre-resolved object without model or endpoint returns undefined.
    const staticMulti = openaiModelCapabilities("gpt-5");
    expect(supportsNativeToolCalling(staticMulti)).toBeUndefined();
    expect(
      supportsNativeToolCalling(staticMulti, undefined, {
        endpoint: "responses",
      })
    ).toBe(true);
    expect(
      supportsNativeToolCalling(staticMulti, undefined, { endpoint: "chat" })
    ).toBe(true);
  });

  it("handles Google generative-ai / interactions and single-endpoint providers without suffixes", () => {
    const googleGenerate = {
      provider: "google.generative-ai",
      modelId: "gemini-2.5-pro",
    };
    const googleInteractions = {
      provider: "google.generative-ai.interactions",
      modelId: "gemini-2.5-pro",
    };
    const perplexityModel = {
      provider: "perplexity",
      modelId: "sonar",
    };

    expect(supportsNativeToolCalling(googleLookup, googleGenerate)).toBe(true);
    expect(supportsNativeToolCalling(googleLookup, googleInteractions)).toBe(
      false
    );
    expect(
      toToolResponseMediaCapabilities(googleLookup, googleGenerate)
    ).toEqual({
      image: true,
      audio: true,
      video: true,
      file: true,
    });

    // Perplexity has no provider suffix and a single language endpoint alongside embedding.
    expect(supportsNativeToolCalling(perplexityLookup, perplexityModel)).toBe(
      false
    );
    expect(
      toToolResponseMediaCapabilities(perplexityLookup, perplexityModel)
    ).toEqual({
      image: true,
      audio: false,
    });
  });

  it("selects the matching provider from a lookup array even on shared model IDs", () => {
    const providerA: ModelCapabilityLookup = (modelId) => ({
      provider: "provider-a",
      modelId,
      endpoints: {
        chat: {
          operation: "language",
          capabilities: { tools: { usage: true } },
        },
      },
    });
    const providerB: ModelCapabilityLookup = (modelId) => ({
      provider: "provider-b",
      modelId,
      endpoints: {
        chat: {
          operation: "language",
          capabilities: { tools: { usage: false } },
        },
      },
    });

    const lookups = [providerA, providerB] as const;

    expect(
      supportsNativeToolCalling(lookups, {
        provider: "provider-a.chat",
        modelId: "shared-model",
      })
    ).toBe(true);
    expect(
      supportsNativeToolCalling(lookups, {
        provider: "provider-b.chat",
        modelId: "shared-model",
      })
    ).toBe(false);
    expect(
      supportsNativeToolCalling(lookups, {
        provider: "provider-c.chat",
        modelId: "shared-model",
      })
    ).toBeUndefined();
  });

  it("treats unknown and conditional capabilities conservatively", () => {
    const conditionalCaps: ProviderModelCapabilities = {
      provider: "anthropic",
      modelId: "claude-conditional",
      endpoints: {
        messages: {
          operation: "language",
          capabilities: {
            inputs: {
              image: { condition: "Requires beta header." },
              audio: "unknown",
              file: true,
            },
            tools: {
              usage: { condition: "Only without extended mode." },
              streaming: "unknown",
            },
          },
        },
      },
    };

    expect(supportsNativeToolCalling(conditionalCaps)).toBeUndefined();
    expect(toToolResponseMediaCapabilities(conditionalCaps)).toEqual({
      image: false,
      audio: false,
      file: true,
    });
  });

  it("plugs into tool-response formatters via mediaStrategy auto mode", () => {
    const capabilities = toToolResponseMediaCapabilities(
      openaiModelCapabilities("gpt-5"),
      undefined,
      { endpoint: "responses" }
    );
    const formatter = createHermesToolResponseFormatter({
      mediaStrategy: { mode: "auto", capabilities },
    });

    const imageResult = formatter({
      type: "tool-result",
      toolCallId: "tc-1",
      toolName: "capture_screen",
      output: {
        type: "content",
        value: [{ type: "image-url", url: "https://example.com/a.png" }],
      },
    });
    expect(typeof imageResult).toBe("string");
    expect(imageResult).toContain("https://example.com/a.png");

    const audioResult = formatter({
      type: "tool-result",
      toolCallId: "tc-2",
      toolName: "record_audio",
      output: {
        type: "content",
        value: [
          {
            type: "file-data",
            data: "Zm9v",
            mediaType: "audio/mpeg",
          },
        ],
      },
    });
    expect(typeof audioResult).toBe("string");
    expect(audioResult).toContain("[File: audio/mpeg]");
  });

  it("guards against prototype keys and malformed capability objects", () => {
    const emptyCaps: ProviderModelCapabilities = {
      provider: "custom",
      modelId: "m1",
      endpoints: {},
    };

    expect(
      resolveLanguageModelCapabilities(emptyCaps, undefined, {
        endpoint: "constructor",
      })
    ).toBeUndefined();
    expect(
      resolveLanguageModelCapabilities(emptyCaps, undefined, {
        endpoint: "toString",
      })
    ).toBeUndefined();
    expect(
      supportsNativeToolCalling(
        (() => null) as unknown as ModelCapabilityLookup,
        { provider: "custom", modelId: "m1" }
      )
    ).toBeUndefined();
  });

  it("validates provider and modelId on pre-resolved capability objects when model is provided", () => {
    const gpt5Caps = openaiModelCapabilities("gpt-5");

    expect(
      supportsNativeToolCalling(gpt5Caps, {
        provider: "openai.responses",
        modelId: "gpt-5",
      })
    ).toBe(true);
    expect(
      supportsNativeToolCalling(gpt5Caps, {
        provider: "openai.chat",
        modelId: "custom-ft-model",
      })
    ).toBeUndefined();
    expect(
      supportsNativeToolCalling(gpt5Caps, {
        provider: "openrouter.chat",
        modelId: "gpt-5",
      })
    ).toBeUndefined();
  });

  it("resolves default language endpoint keys, handles dotted provider IDs, and rejects sub-provider collisions", () => {
    // Default `getModelCapabilities` endpoint key (`language`) works with suffixed `model.provider`.
    const defaultKeyLookup: ModelCapabilityLookup = (modelId) => ({
      provider: "bedrock",
      modelId,
      endpoints: {
        language: {
          operation: "language",
          capabilities: { tools: { usage: true } },
        },
      },
    });
    expect(
      supportsNativeToolCalling(defaultKeyLookup, {
        provider: "bedrock.converse",
        modelId: "claude",
      })
    ).toBe(true);

    // Dotted provider ID matching `model.provider` exactly does not treat part of provider ID as suffix.
    const dottedProviderLookup: ModelCapabilityLookup = (modelId) => ({
      provider: "acme.ai",
      modelId,
      endpoints: {
        chat: {
          operation: "language",
          capabilities: { tools: { usage: false } },
        },
      },
    });
    expect(
      supportsNativeToolCalling(dottedProviderLookup, {
        provider: "acme.ai",
        modelId: "m1",
      })
    ).toBe(false);

    // Multi-segment sub-providers must not collide with `@ai-sdk/google`, `@ai-sdk/openai`, or default `language` catalogs.
    expect(
      supportsNativeToolCalling(googleLookup, {
        provider: "google.vertex.interactions",
        modelId: "gemini-2.5-pro",
      })
    ).toBeUndefined();
    expect(
      supportsNativeToolCalling(openaiModelCapabilities, {
        provider: "openai.proxy.chat",
        modelId: "gpt-5",
      })
    ).toBeUndefined();
    expect(
      supportsNativeToolCalling(defaultKeyLookup, {
        provider: "bedrock.proxy.chat",
        modelId: "claude",
      })
    ).toBeUndefined();

    // Empty capability provider must fail closed against a non-empty model provider.
    expect(
      supportsNativeToolCalling(
        {
          provider: "",
          modelId: "m1",
          endpoints: {
            chat: {
              operation: "language",
              capabilities: { tools: { usage: true } },
            },
          },
        },
        { provider: "openai.chat", modelId: "m1" }
      )
    ).toBeUndefined();
  });

  it("does not short-circuit lookup arrays on a broader provider prefix and prefers the most specific provider", () => {
    const vertexLookup: ModelCapabilityLookup = (modelId) => {
      if (modelId !== "gemini-2.5-pro") {
        return;
      }
      return {
        provider: "google.vertex",
        modelId,
        endpoints: {
          chat: {
            operation: "language",
            capabilities: { tools: { usage: false } },
          },
        },
      };
    };

    const supplementalOpenAICompletion: ModelCapabilityLookup = (modelId) => ({
      provider: "openai",
      modelId,
      endpoints: {
        completion: {
          operation: "language",
          capabilities: { tools: { usage: false } },
        },
      },
    });

    // `googleLookup` matches the `"google."` prefix first, but lacks a `vertex.chat` endpoint;
    // array resolution must continue to `vertexLookup` and match `google.vertex`.
    expect(
      supportsNativeToolCalling([googleLookup, vertexLookup], {
        provider: "google.vertex.chat",
        modelId: "gemini-2.5-pro",
      })
    ).toBe(false);
    expect(
      supportsNativeToolCalling([googleLookup, vertexLookup], {
        provider: "google.vertex",
        modelId: "gemini-2.5-pro",
      })
    ).toBe(false);

    // Supplemental lookup providing an endpoint absent from an earlier lookup for the same provider.
    expect(
      supportsNativeToolCalling(
        [openaiModelCapabilities, supplementalOpenAICompletion],
        {
          provider: "openai.completion",
          modelId: "gpt-5",
        }
      )
    ).toBe(false);

    // Fail closed when a more specific provider matches with an ambiguous endpoint
    // rather than falling open to a broader provider's default `language` endpoint.
    const broadGoogleLanguage: ModelCapabilityLookup = (modelId) => ({
      provider: "google",
      modelId,
      endpoints: {
        language: {
          operation: "language",
          capabilities: { tools: { usage: true } },
        },
      },
    });
    const ambiguousVertex: ModelCapabilityLookup = (modelId) => ({
      provider: "google.vertex",
      modelId,
      endpoints: {
        chat: {
          operation: "language",
          capabilities: { tools: { usage: true } },
        },
        completion: {
          operation: "language",
          capabilities: { tools: { usage: false } },
        },
      },
    });
    expect(
      supportsNativeToolCalling([broadGoogleLanguage, ambiguousVertex], {
        provider: "google.vertex",
        modelId: "m1",
      })
    ).toBeUndefined();

    // When `model.provider` is empty, array order takes precedence over provider name length.
    const shortProvider: ModelCapabilityLookup = (modelId) => ({
      provider: "openai",
      modelId,
      endpoints: {
        chat: {
          operation: "language",
          capabilities: { tools: { usage: false } },
        },
      },
    });
    const longerProvider: ModelCapabilityLookup = (modelId) => ({
      provider: "openrouter",
      modelId,
      endpoints: {
        chat: {
          operation: "language",
          capabilities: { tools: { usage: true } },
        },
      },
    });
    expect(
      supportsNativeToolCalling([shortProvider, longerProvider], {
        provider: "",
        modelId: "m1",
      })
    ).toBe(false);
  });

  it("respects explicit inputs.file: false even when inputs.pdf is true", () => {
    const caps: ProviderModelCapabilities = {
      provider: "custom",
      modelId: "pdf-only-no-generic-file",
      endpoints: {
        chat: {
          operation: "language",
          capabilities: {
            inputs: { image: true, audio: false, file: false, pdf: true },
          },
        },
      },
    };

    expect(toToolResponseMediaCapabilities(caps)).toEqual({
      image: true,
      audio: false,
      file: false,
    });
  });
});
