import { openaiModelCapabilities } from "@ai-sdk/openai";
import type {
  LanguageModelV4,
  LanguageModelV4CallOptions,
  LanguageModelV4FunctionTool,
  LanguageModelV4StreamPart,
} from "@ai-sdk/provider";
import { wrapLanguageModel } from "ai";
import { describe, expect, it, vi } from "vitest";
import { hermesSystemPromptTemplate } from "../../core/prompts/hermes-prompt";
import { hermesProtocol } from "../../core/protocols/hermes/protocol";
import type { ModelCapabilityLookup } from "../../core/utils/transport/model-capabilities";
import type { ToolCallMiddlewareDebugSummary } from "../../core/utils/transport/provider-options";
import {
  getMiddlewareInternalState,
  isMiddlewareBypassed,
} from "../../core/utils/transport/provider-options";
import { wrapGenerate } from "../../generate-handler";
import { hermesToolMiddleware } from "../../preconfigured-middleware";
import { wrapStream } from "../../stream-handler";
import { createToolMiddleware } from "../../tool-call-middleware";
import { transformParams } from "../../transform-handler";

const weatherTools: LanguageModelV4FunctionTool[] = [
  {
    type: "function",
    name: "get_weather",
    description: "Get weather",
    inputSchema: {
      type: "object",
      properties: { city: { type: "string" } },
      required: ["city"],
    },
  },
];

const ZERO_USAGE = {
  inputTokens: {
    total: 1,
    noCache: undefined,
    cacheRead: undefined,
    cacheWrite: undefined,
  },
  outputTokens: {
    total: 1,
    text: undefined,
    reasoning: undefined,
  },
};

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
  if (modelId === "conditional-model") {
    return {
      provider: "togetherai",
      modelId,
      endpoints: {
        chat: {
          operation: "language",
          capabilities: {
            tools: {
              usage: { condition: "Only with strict mode." },
              streaming: "unknown",
            },
          },
        },
      },
    };
  }
};

function createMockModel(options: {
  modelId: string;
  provider: string;
  generateText?: string;
  nativeToolCall?: boolean;
}) {
  const seenGenerateParams: LanguageModelV4CallOptions[] = [];
  const seenStreamParams: LanguageModelV4CallOptions[] = [];

  const model: LanguageModelV4 = {
    specificationVersion: "v4",
    provider: options.provider,
    modelId: options.modelId,
    supportedUrls: {},
    doGenerate: (callParams) => {
      seenGenerateParams.push(callParams);
      return Promise.resolve({
        content: options.nativeToolCall
          ? [
              {
                type: "tool-call" as const,
                toolCallId: "native-1",
                toolName: "get_weather",
                input: '{"city":"Seoul"}',
              },
            ]
          : [
              {
                type: "text" as const,
                text:
                  options.generateText ??
                  '<tool_call>{"name":"get_weather","arguments":{"city":"Seoul"}}</tool_call>',
              },
            ],
        finishReason: options.nativeToolCall
          ? { unified: "tool-calls" as const, raw: "tool_calls" }
          : { unified: "stop" as const, raw: "stop" },
        usage: ZERO_USAGE,
        warnings: [],
      });
    },
    doStream: (callParams) => {
      seenStreamParams.push(callParams);
      const parts: LanguageModelV4StreamPart[] = options.nativeToolCall
        ? [
            {
              type: "tool-call",
              toolCallId: "native-stream-1",
              toolName: "get_weather",
              input: '{"city":"Seoul"}',
            },
            {
              type: "finish",
              finishReason: { unified: "tool-calls", raw: "tool_calls" },
              usage: ZERO_USAGE,
            },
          ]
        : [
            { type: "text-start", id: "t1" },
            {
              type: "text-delta",
              id: "t1",
              delta:
                options.generateText ??
                '<tool_call>{"name":"get_weather","arguments":{"city":"Seoul"}}</tool_call>',
            },
            { type: "text-end", id: "t1" },
            {
              type: "finish",
              finishReason: { unified: "stop", raw: "stop" },
              usage: ZERO_USAGE,
            },
          ];

      return Promise.resolve({
        stream: new ReadableStream<LanguageModelV4StreamPart>({
          start(controller) {
            for (const part of parts) {
              controller.enqueue(part);
            }
            controller.close();
          },
        }),
      });
    },
  };

  return { model, seenGenerateParams, seenStreamParams };
}

async function drainStream(
  stream: ReadableStream<LanguageModelV4StreamPart>
): Promise<LanguageModelV4StreamPart[]> {
  const parts: LanguageModelV4StreamPart[] = [];
  const reader = stream.getReader();
  while (true) {
    const { done, value } = await reader.read();
    if (done) {
      break;
    }
    parts.push(value);
  }
  return parts;
}

describe("capability-aware middleware activation", () => {
  it("bypasses models with native tool calling in auto mode (generate + stream)", async () => {
    const middleware = createToolMiddleware({
      protocol: hermesProtocol(),
      promptStrategy: { mode: "text", template: hermesSystemPromptTemplate },
      activation: {
        mode: "auto",
        capabilities: [openaiModelCapabilities, togetheraiLookup],
      },
    });

    const { model, seenGenerateParams, seenStreamParams } = createMockModel({
      provider: "openai.responses",
      modelId: "gpt-5",
      nativeToolCall: true,
    });

    const wrapped = wrapLanguageModel({ model, middleware });
    const prompt = [
      {
        role: "user" as const,
        content: [{ type: "text" as const, text: "hi" }],
      },
    ];
    const providerTool = {
      type: "provider",
      id: "openai.web_search",
      name: "web_search",
      args: {},
    } as unknown as LanguageModelV4CallOptions["tools"] extends
      | Array<infer T>
      | undefined
      ? T
      : never;

    const genRes = await wrapped.doGenerate({
      prompt,
      tools: [...weatherTools, providerTool],
      toolChoice: { type: "auto" },
    });

    // Native tools, provider-defined tools, toolChoice, and prompt pass through untouched.
    expect(seenGenerateParams[0]?.prompt).toBe(prompt);
    expect(seenGenerateParams[0]?.tools).toHaveLength(2);
    expect(seenGenerateParams[0]?.toolChoice).toEqual({ type: "auto" });
    expect(seenGenerateParams[0]?.providerOptions).toBeUndefined();
    expect(genRes.content).toEqual([
      {
        type: "tool-call",
        toolCallId: "native-1",
        toolName: "get_weather",
        input: '{"city":"Seoul"}',
      },
    ]);
    expect(genRes.warnings).toEqual([]);

    const streamRes = await wrapped.doStream({
      prompt,
      tools: [...weatherTools, providerTool],
      toolChoice: { type: "auto" },
    });
    const streamParts = await drainStream(streamRes.stream);
    expect(seenStreamParams[0]?.prompt).toBe(prompt);
    expect(seenStreamParams[0]?.tools).toHaveLength(2);
    expect(streamParts[0]).toEqual({
      type: "tool-call",
      toolCallId: "native-stream-1",
      toolName: "get_weather",
      input: '{"city":"Seoul"}',
    });
  });

  it("activates middleware when capabilities explicitly declare tools.usage: false", async () => {
    const middleware = createToolMiddleware({
      protocol: hermesProtocol(),
      promptStrategy: { mode: "text", template: hermesSystemPromptTemplate },
      activation: {
        mode: "auto",
        capabilities: [openaiModelCapabilities, togetheraiLookup],
      },
    });

    const { model, seenGenerateParams, seenStreamParams } = createMockModel({
      provider: "togetherai.completion",
      modelId: "meta-llama/Meta-Llama-3.1-8B-Instruct-Turbo",
    });

    const wrapped = wrapLanguageModel({ model, middleware });
    const prompt = [
      {
        role: "user" as const,
        content: [{ type: "text" as const, text: "hi" }],
      },
    ];

    const genRes = await wrapped.doGenerate({ prompt, tools: weatherTools });
    expect(seenGenerateParams[0]?.tools).toEqual([]);
    expect(seenGenerateParams[0]?.prompt.some((m) => m.role === "system")).toBe(
      true
    );
    expect(genRes.content).toEqual([
      expect.objectContaining({
        type: "tool-call",
        toolName: "get_weather",
        input: '{"city":"Seoul"}',
      }),
    ]);
    expect(genRes.finishReason).toEqual({
      unified: "tool-calls",
      raw: "stop",
    });

    const streamRes = await wrapped.doStream({ prompt, tools: weatherTools });
    const streamParts = await drainStream(streamRes.stream);
    expect(seenStreamParams[0]?.tools).toEqual([]);
    expect(streamParts).toContainEqual(
      expect.objectContaining({
        type: "tool-call",
        toolName: "get_weather",
        input: '{"city":"Seoul"}',
      })
    );
  });

  it("falls back according to onUnknown for unlisted, mismatched-provider, and conditional models", async () => {
    const activateOnUnknown = createToolMiddleware({
      protocol: hermesProtocol(),
      promptStrategy: { mode: "text", template: hermesSystemPromptTemplate },
      activation: {
        mode: "auto",
        capabilities: [openaiModelCapabilities, togetheraiLookup],
      },
    });
    const bypassOnUnknown = createToolMiddleware({
      protocol: hermesProtocol(),
      promptStrategy: { mode: "text", template: hermesSystemPromptTemplate },
      activation: {
        mode: "auto",
        capabilities: [openaiModelCapabilities, togetheraiLookup],
        onUnknown: "bypass",
      },
    });

    const cases = [
      { provider: "openrouter.chat", modelId: "gpt-5" },
      { provider: "togetherai.chat", modelId: "conditional-model" },
      { provider: "custom.chat", modelId: "unknown-model" },
    ];

    for (const modelInfo of cases) {
      const m1 = createMockModel(modelInfo);
      await wrapLanguageModel({
        model: m1.model,
        middleware: activateOnUnknown,
      }).doGenerate({
        prompt: [{ role: "user", content: [{ type: "text", text: "hi" }] }],
        tools: weatherTools,
      });
      expect(m1.seenGenerateParams[0]?.tools).toEqual([]);

      const m2 = createMockModel({ ...modelInfo, nativeToolCall: true });
      await wrapLanguageModel({
        model: m2.model,
        middleware: bypassOnUnknown,
      }).doGenerate({
        prompt: [{ role: "user", content: [{ type: "text", text: "hi" }] }],
        tools: weatherTools,
      });
      expect(m2.seenGenerateParams[0]?.tools).toEqual(weatherTools);
    }
  });

  it("supports per-call mode overrides (force and bypass), strips toolCallMiddleware, and resets reused debugSummary", async () => {
    const autoMiddleware = createToolMiddleware({
      protocol: hermesProtocol(),
      promptStrategy: { mode: "text", template: hermesSystemPromptTemplate },
      activation: {
        mode: "auto",
        capabilities: openaiModelCapabilities,
      },
    });

    // 1. Force activation on a native-capable model
    const forcedMock = createMockModel({
      provider: "openai.responses",
      modelId: "gpt-5",
    });
    const debugSummary: ToolCallMiddlewareDebugSummary = {};
    const forcedRes = await wrapLanguageModel({
      model: forcedMock.model,
      middleware: autoMiddleware,
    }).doGenerate({
      prompt: [{ role: "user", content: [{ type: "text", text: "hi" }] }],
      tools: weatherTools,
      providerOptions: {
        openai: { user: "u1" },
        toolCallMiddleware: {
          mode: "force",
          debugSummary,
        },
      } as unknown as LanguageModelV4CallOptions["providerOptions"],
    });
    expect(forcedMock.seenGenerateParams[0]?.tools).toEqual([]);
    expect(forcedMock.seenGenerateParams[0]?.providerOptions).toEqual({
      openai: { user: "u1" },
    });
    expect(forcedRes.content).toEqual([
      expect.objectContaining({ type: "tool-call", toolName: "get_weather" }),
    ]);
    expect(debugSummary.toolCalls).toBeDefined();

    // 2. Per-call bypass on an always-active preconfigured middleware resets reused debugSummary
    const bypassedMock = createMockModel({
      provider: "custom.chat",
      modelId: "custom-model",
      nativeToolCall: true,
    });
    const bypassedRes = await wrapLanguageModel({
      model: bypassedMock.model,
      middleware: hermesToolMiddleware,
    }).doGenerate({
      prompt: [{ role: "user", content: [{ type: "text", text: "hi" }] }],
      tools: weatherTools,
      providerOptions: {
        custom: { flag: true },
        toolCallMiddleware: {
          mode: "bypass",
          debugSummary,
        },
      } as unknown as LanguageModelV4CallOptions["providerOptions"],
    });
    expect(bypassedMock.seenGenerateParams[0]?.tools).toEqual(weatherTools);
    expect(bypassedMock.seenGenerateParams[0]?.providerOptions).toEqual({
      custom: { flag: true },
    });
    expect(bypassedRes.content).toEqual([
      expect.objectContaining({ type: "tool-call", toolCallId: "native-1" }),
    ]);
    expect(debugSummary).toEqual({
      originalText: "",
      toolCalls: "[]",
    });
  });

  it("replaces stale _internal state when reusing providerOptions across active and bypassed calls", () => {
    const activeParams = transformParams({
      protocol: hermesProtocol(),
      promptStrategy: { mode: "text", template: hermesSystemPromptTemplate },
      params: {
        prompt: [{ role: "user", content: [{ type: "text", text: "first" }] }],
        tools: weatherTools,
        toolChoice: { type: "required" },
        providerOptions: {
          toolCallMiddleware: { emitRawToolCallTextOnError: true },
        },
      },
    });
    expect(isMiddlewareBypassed(activeParams)).toBe(false);

    const bypassedParams = transformParams({
      protocol: hermesProtocol(),
      promptStrategy: { mode: "text", template: hermesSystemPromptTemplate },
      activation: { mode: "auto", capabilities: openaiModelCapabilities },
      model: { provider: "openai.responses", modelId: "gpt-5" },
      params: {
        prompt: [{ role: "user", content: [{ type: "text", text: "second" }] }],
        tools: weatherTools,
        toolChoice: { type: "auto" },
        providerOptions: activeParams.providerOptions,
      },
    });
    expect(isMiddlewareBypassed(bypassedParams)).toBe(true);
    expect(getMiddlewareInternalState(bypassedParams.providerOptions)).toEqual({
      bypassed: true,
    });
    expect(bypassedParams.tools).toEqual(weatherTools);
    expect(bypassedParams.toolChoice).toEqual({ type: "auto" });

    // Reusing bypassedParams.providerOptions on an active call clears `bypassed`.
    const reactivated = transformParams({
      protocol: hermesProtocol(),
      promptStrategy: { mode: "text", template: hermesSystemPromptTemplate },
      params: {
        prompt: [{ role: "user", content: [{ type: "text", text: "third" }] }],
        tools: weatherTools,
        providerOptions: bypassedParams.providerOptions,
      },
    });
    expect(isMiddlewareBypassed(reactivated)).toBe(false);
    expect(reactivated.tools).toEqual([]);
  });

  it("honors _internal.bypassed in direct wrapGenerate and wrapStream calls and preserves custom thunks", async () => {
    const rawGenerateResult = {
      content: [{ type: "text" as const, text: "<tool_call>raw</tool_call>" }],
      finishReason: { unified: "stop" as const, raw: "stop" },
      usage: ZERO_USAGE,
      warnings: [],
    };
    const doGenerate = vi.fn().mockResolvedValue(rawGenerateResult);
    const genRes = await wrapGenerate({
      protocol: hermesProtocol(),
      doGenerate,
      params: {
        providerOptions: {
          toolCallMiddleware: { _internal: { bypassed: true } },
        },
      },
    });
    expect(genRes).toBe(rawGenerateResult);

    const rawStreamResult = {
      stream: new ReadableStream<LanguageModelV4StreamPart>({
        start(controller) {
          controller.enqueue({ type: "text-delta", id: "t1", delta: "raw" });
          controller.close();
        },
      }),
    };
    const doStream = vi.fn().mockResolvedValue(rawStreamResult);
    const streamRes = await wrapStream({
      protocol: hermesProtocol(),
      doGenerate,
      doStream,
      params: {
        providerOptions: {
          toolCallMiddleware: { _internal: { bypassed: true } },
        },
      },
    });
    expect(streamRes).toBe(rawStreamResult);

    // Custom doGenerate/doStream thunks are preserved when bypassing without toolCallMiddleware options.
    const middleware = createToolMiddleware({
      protocol: hermesProtocol(),
      promptStrategy: { mode: "text", template: hermesSystemPromptTemplate },
      activation: { mode: "auto", capabilities: openaiModelCapabilities },
    });
    const modelDoGenerate = vi.fn(() => Promise.reject(new Error("bypassed")));
    const customDoGenerate = vi.fn().mockResolvedValue(rawGenerateResult);
    const model: LanguageModelV4 = {
      specificationVersion: "v4",
      provider: "openai.responses",
      modelId: "gpt-5",
      supportedUrls: {},
      doGenerate: modelDoGenerate,
      doStream: vi.fn(() => Promise.reject(new Error("bypassed"))),
    };

    const res = await middleware.wrapGenerate?.({
      doGenerate: customDoGenerate,
      doStream: vi.fn(),
      params: {
        prompt: [{ role: "user", content: [{ type: "text", text: "hi" }] }],
      },
      model,
    });
    expect(res).toBe(rawGenerateResult);
    expect(customDoGenerate).toHaveBeenCalledTimes(1);
    expect(modelDoGenerate).not.toHaveBeenCalled();
  });

  it("marks _internal.bypassed even when caller omitted providerOptions so direct transformParams -> wrapGenerate/wrapStream skips parsing", async () => {
    const transformed = transformParams({
      protocol: hermesProtocol(),
      promptStrategy: { mode: "text", template: hermesSystemPromptTemplate },
      activation: { mode: "auto", capabilities: openaiModelCapabilities },
      model: { provider: "openai.responses", modelId: "gpt-5" },
      params: {
        prompt: [{ role: "user", content: [{ type: "text", text: "hi" }] }],
        tools: weatherTools,
      },
    });

    expect(isMiddlewareBypassed(transformed)).toBe(true);
    expect(transformed.tools).toEqual(weatherTools);

    const rawResult = {
      content: [
        {
          type: "text" as const,
          text: '<tool_call>{"name":"get_weather","arguments":{"city":"Seoul"}}</tool_call>',
        },
      ],
      finishReason: { unified: "stop" as const, raw: "stop" },
      usage: ZERO_USAGE,
      warnings: [],
    };
    const genRes = await wrapGenerate({
      protocol: hermesProtocol(),
      doGenerate: () => Promise.resolve(rawResult),
      params: transformed,
    });
    expect(genRes).toBe(rawResult);

    const rawStreamResult = {
      stream: new ReadableStream<LanguageModelV4StreamPart>({
        start(controller) {
          controller.enqueue({
            type: "text-delta",
            id: "t1",
            delta:
              '<tool_call>{"name":"get_weather","arguments":{"city":"Seoul"}}</tool_call>',
          });
          controller.close();
        },
      }),
    };
    const streamRes = await wrapStream({
      protocol: hermesProtocol(),
      doGenerate: () => Promise.resolve(rawResult),
      doStream: () => Promise.resolve(rawStreamResult),
      params: transformed,
    });
    expect(streamRes).toBe(rawStreamResult);
  });

  it("evaluates capability lookup only once per request through wrapLanguageModel", async () => {
    const dynamicLookup = vi
      .fn<ModelCapabilityLookup>()
      .mockReturnValueOnce({
        provider: "custom",
        modelId: "m1",
        endpoints: {
          chat: {
            operation: "language",
            capabilities: { tools: { usage: false } },
          },
        },
      })
      // Second call would flip to native-supported if wrapGenerate re-queried.
      .mockReturnValue({
        provider: "custom",
        modelId: "m1",
        endpoints: {
          chat: {
            operation: "language",
            capabilities: { tools: { usage: true } },
          },
        },
      });

    const middleware = createToolMiddleware({
      protocol: hermesProtocol(),
      promptStrategy: { mode: "text", template: hermesSystemPromptTemplate },
      activation: { mode: "auto", capabilities: dynamicLookup },
    });
    const { model } = createMockModel({
      provider: "custom.chat",
      modelId: "m1",
    });

    const res = await wrapLanguageModel({ model, middleware }).doGenerate({
      prompt: [{ role: "user", content: [{ type: "text", text: "hi" }] }],
      tools: weatherTools,
    });

    expect(dynamicLookup).toHaveBeenCalledTimes(1);
    expect(res.content).toEqual([
      expect.objectContaining({
        type: "tool-call",
        toolName: "get_weather",
        input: '{"city":"Seoul"}',
      }),
    ]);
  });

  it("preserves LanguageModelV4CallOptions return type on transformParams without casts", () => {
    const callOptions: LanguageModelV4CallOptions = {
      prompt: [{ role: "user", content: [{ type: "text", text: "hi" }] }],
      tools: weatherTools,
      toolChoice: { type: "auto" },
    };

    const transformed: LanguageModelV4CallOptions = transformParams({
      protocol: hermesProtocol(),
      promptStrategy: { mode: "text", template: hermesSystemPromptTemplate },
      activation: { mode: "auto", capabilities: openaiModelCapabilities },
      model: { provider: "openai.responses", modelId: "gpt-5" },
      params: callOptions,
    });

    expect(isMiddlewareBypassed(transformed)).toBe(true);
    expect(transformed.tools).toEqual(weatherTools);
    expect(transformed.toolChoice).toEqual({ type: "auto" });
  });
});
