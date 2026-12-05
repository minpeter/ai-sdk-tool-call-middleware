import type {
  LanguageModelV4Content,
  LanguageModelV4StreamPart,
  SharedV4ProviderOptions,
} from "@ai-sdk/provider";
import { generateText, streamText, tool, wrapLanguageModel } from "ai";
import { MockLanguageModelV4 } from "ai/test";
import { describe, expect, it, vi } from "vitest";
import { z } from "zod";
import {
  glm5ToolMiddleware,
  hermesToolMiddleware,
} from "../../preconfigured-middleware";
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
              } else if (part.type === "file") {
                controller.enqueue(part);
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
  it("flags a reasoning-only generate result with a warning and metadata, not onError", async () => {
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
    // onError carries parser diagnostics; benchmarks count every call.
    expect(onError).not.toHaveBeenCalled();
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
    expect(onError).not.toHaveBeenCalled();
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
    [
      "a file",
      [
        {
          type: "file",
          mediaType: "image/png",
          data: { type: "data", data: "iVBORw0KGgo=" },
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

  it("does not flag a tool call that the parser dropped", async () => {
    // glm5 fails closed on an undeclared tool: the model did answer, so this
    // is a parser drop (reported through onError), not an empty response.
    for (const mode of ["generate", "stream"] as const) {
      const onError = vi.fn();
      const options = {
        model: wrapLanguageModel({
          model: model([
            ...reasoningOnly,
            { type: "text", text: "<tool_call>missing_tool</tool_call>" },
          ]),
          middleware: glm5ToolMiddleware,
        }),
        prompt: "Weather in Seoul?",
        tools,
        providerOptions: withOnError(onError),
      };
      const metadata =
        mode === "generate"
          ? (await generateText(options)).providerMetadata
          : await streamText(options).providerMetadata;
      expect(metadata?.toolCallMiddleware?.emptyResponse).toBeUndefined();
      expect(onError).toHaveBeenCalledWith(
        expect.stringContaining("Could not parse"),
        expect.anything()
      );
    }
  });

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
