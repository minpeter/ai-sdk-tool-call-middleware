import type {
  LanguageModelV4Content,
  LanguageModelV4StreamPart,
  SharedV4ProviderOptions,
} from "@ai-sdk/provider";
import { generateText, streamText, tool, wrapLanguageModel } from "ai";
import { MockLanguageModelV4 } from "ai/test";
import { describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { EMPTY_RESPONSE_DIAGNOSTIC } from "../../core/utils/diagnostics/empty-response";
import { hermesToolMiddleware } from "../../preconfigured-middleware";
import { mockFinishReason, zeroUsage } from "../test-helpers";

const tools = {
  get_weather: tool({
    inputSchema: z.object({ city: z.string() }),
    execute: () => "sunny",
  }),
};

function model(content: LanguageModelV4Content[], finish = "stop") {
  const finishReason = mockFinishReason(finish as "stop");
  return new MockLanguageModelV4({
    doGenerate: () =>
      Promise.resolve({
        content,
        finishReason,
        usage: zeroUsage,
        warnings: [],
      }),
    doStream: () =>
      Promise.resolve({
        stream: new ReadableStream<LanguageModelV4StreamPart>({
          start(controller) {
            controller.enqueue({ type: "stream-start", warnings: [] });
            for (const part of content) {
              if (part.type === "reasoning") {
                controller.enqueue({ type: "reasoning-start", id: "r" });
                controller.enqueue({
                  type: "reasoning-delta",
                  id: "r",
                  delta: part.text,
                });
                controller.enqueue({ type: "reasoning-end", id: "r" });
              } else if (part.type === "text") {
                controller.enqueue({ type: "text-start", id: "t" });
                controller.enqueue({
                  type: "text-delta",
                  id: "t",
                  delta: part.text,
                });
                controller.enqueue({ type: "text-end", id: "t" });
              }
            }
            controller.enqueue({
              type: "finish",
              finishReason,
              usage: zeroUsage,
            });
            controller.close();
          },
        }),
      }),
  });
}

// onError is a function, which the JSON-typed providerOptions cannot express.
const withOnError = (onError: unknown) =>
  ({ toolCallMiddleware: { onError } }) as unknown as SharedV4ProviderOptions;

const reasoningOnly: LanguageModelV4Content[] = [
  { type: "reasoning", text: "I should call get_weather for Seoul." },
];

describe("empty tool-enabled responses", () => {
  it("flags a reasoning-only generate result with a warning, metadata and onError", async () => {
    const onError = vi.fn();
    const result = await generateText({
      model: wrapLanguageModel({
        model: model(reasoningOnly),
        middleware: hermesToolMiddleware,
      }),
      prompt: "Weather in Seoul?",
      tools,
      providerOptions: withOnError(onError),
    });

    expect(result.providerMetadata?.toolCallMiddleware?.emptyResponse).toEqual({
      finishReason: "stop",
      reasoning: true,
    });
    expect(result.warnings).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          type: "other",
          message: expect.stringContaining("only reasoning"),
        }),
      ])
    );
    expect(onError).toHaveBeenCalledWith(EMPTY_RESPONSE_DIAGNOSTIC, {
      finishReason: "stop",
      reasoning: true,
    });
  });

  it("points at maxOutputTokens when the output limit cut the response", async () => {
    const result = await generateText({
      model: wrapLanguageModel({
        model: model(reasoningOnly, "length"),
        middleware: hermesToolMiddleware,
      }),
      prompt: "Weather in Seoul?",
      tools,
    });

    expect(result.warnings).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          message: expect.stringContaining("maxOutputTokens"),
        }),
      ])
    );
  });

  it("flags a reasoning-only stream on the finish part", async () => {
    const onError = vi.fn();
    const result = streamText({
      model: wrapLanguageModel({
        model: model(reasoningOnly),
        middleware: hermesToolMiddleware,
      }),
      prompt: "Weather in Seoul?",
      tools,
      providerOptions: withOnError(onError),
    });

    expect(
      (await result.providerMetadata)?.toolCallMiddleware?.emptyResponse
    ).toEqual({ finishReason: "stop", reasoning: true });
    expect(onError).toHaveBeenCalledWith(EMPTY_RESPONSE_DIAGNOSTIC, {
      finishReason: "stop",
      reasoning: true,
    });
  });

  it.each([
    ["visible text", [{ type: "text", text: "It is sunny." }]],
    [
      "a tool call",
      [
        {
          type: "text",
          text: '<tool_call>{"name":"get_weather","arguments":{"city":"Seoul"}}</tool_call>',
        },
      ],
    ],
  ] as [string, LanguageModelV4Content[]][])(
    "does not flag a response with %s",
    async (_label, content) => {
      for (const mode of ["generate", "stream"] as const) {
        const options = {
          model: wrapLanguageModel({
            model: model([...reasoningOnly, ...content]),
            middleware: hermesToolMiddleware,
          }),
          prompt: "Weather in Seoul?",
          tools,
        };
        const metadata =
          mode === "generate"
            ? (await generateText(options)).providerMetadata
            : await streamText(options).providerMetadata;
        expect(metadata?.toolCallMiddleware?.emptyResponse).toBeUndefined();
      }
    }
  );

  it("does not flag a call without tools", async () => {
    const result = await generateText({
      model: wrapLanguageModel({
        model: model(reasoningOnly),
        middleware: hermesToolMiddleware,
      }),
      prompt: "Just think.",
    });
    expect(
      result.providerMetadata?.toolCallMiddleware?.emptyResponse
    ).toBeUndefined();
  });
});
