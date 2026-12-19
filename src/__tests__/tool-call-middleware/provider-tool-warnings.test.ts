import { convertReadableStreamToArray } from "@ai-sdk/provider-utils/test";
import { describe, expect, it, vi } from "vitest";

import { hermesProtocol } from "../../core/protocols/hermes/protocol";
import { wrapGenerate } from "../../generate-handler";
import { wrapStream } from "../../stream-handler";
import { createToolMiddleware } from "../../tool-call-middleware";
import { dummyProtocol } from "../fixtures/dummy-protocol";
import { requireTransformParams } from "../test-helpers";

const providerTool = {
  type: "provider" as const,
  id: "openai.web_search" as const,
  name: "web_search",
  args: {},
};

const functionTool = {
  type: "function" as const,
  name: "op",
  description: "desc",
  inputSchema: { type: "object" as const },
};

describe("provider tools are dropped with a spec warning", () => {
  it("transformParams records dropped provider tool names", async () => {
    const mw = createToolMiddleware({
      protocol: hermesProtocol,
      promptStrategy: { mode: "text", template: (t) => `SYS:${t}` },
    });
    const transformParams = requireTransformParams(mw.transformParams);
    const out = await transformParams({
      params: {
        prompt: [{ role: "user", content: [{ type: "text", text: "hi" }] }],
        tools: [functionTool, providerTool],
      },
    } as any);

    expect(
      (
        out.providerOptions as {
          toolCallMiddleware?: {
            _internal?: { droppedProviderTools?: string[] };
          };
        }
      ).toolCallMiddleware?._internal?.droppedProviderTools
    ).toEqual(["web_search"]);
  });

  it("wrapGenerate appends an unsupported warning for dropped tools", async () => {
    const doGenerate = vi.fn().mockResolvedValue({
      content: [{ type: "text", text: "hello" }],
      warnings: [],
      finishReason: { unified: "stop", raw: "stop" },
    });

    const result = await wrapGenerate({
      protocol: dummyProtocol(),
      doGenerate,
      params: {
        providerOptions: {
          toolCallMiddleware: {
            _internal: {
              originalTools: [{ name: "op", inputSchema: '{"type":"object"}' }],
              droppedProviderTools: ["web_search"],
            },
          },
        },
      },
    });

    expect(result.warnings).toEqual([
      expect.objectContaining({
        type: "unsupported",
        feature: "provider tool web_search",
      }),
    ]);
  });

  it("wrapGenerate appends an unsupported warning (plus the empty-response warning) when content is empty", async () => {
    const doGenerate = vi.fn().mockResolvedValue({
      content: [],
      warnings: [],
      finishReason: { unified: "stop", raw: "stop" },
    });

    const result = await wrapGenerate({
      protocol: dummyProtocol(),
      doGenerate,
      params: {
        providerOptions: {
          toolCallMiddleware: {
            _internal: {
              originalTools: [{ name: "op", inputSchema: '{"type":"object"}' }],
              droppedProviderTools: ["web_search"],
            },
          },
        },
      },
    });

    expect(result.warnings).toEqual([
      expect.objectContaining({
        type: "unsupported",
        feature: "provider tool web_search",
      }),
      // A tool-enabled call with no text and no tool call is flagged too.
      expect.objectContaining({
        type: "other",
        message: expect.stringContaining("no text and no tool call"),
      }),
    ]);
  });

  it("wrapStream appends the warning to stream-start", async () => {
    const doStream = vi.fn().mockResolvedValue({
      stream: new ReadableStream({
        start(controller) {
          controller.enqueue({ type: "stream-start", warnings: [] });
          controller.enqueue({
            type: "finish",
            finishReason: { unified: "stop", raw: "stop" },
            usage: {
              inputTokens: {
                total: 0,
                noCache: undefined,
                cacheRead: undefined,
                cacheWrite: undefined,
              },
              outputTokens: { total: 0, text: undefined, reasoning: undefined },
            },
          });
          controller.close();
        },
      }),
    });

    const result = await wrapStream({
      protocol: dummyProtocol(),
      doStream,
      doGenerate: vi.fn(),
      params: {
        providerOptions: {
          toolCallMiddleware: {
            _internal: {
              originalTools: [{ name: "op", inputSchema: '{"type":"object"}' }],
              droppedProviderTools: ["web_search"],
            },
          },
        },
      },
    });

    const parts = await convertReadableStreamToArray(result.stream);
    expect(parts[0]).toMatchObject({
      type: "stream-start",
      warnings: [
        expect.objectContaining({
          type: "unsupported",
          feature: "provider tool web_search",
        }),
      ],
    });
  });

  it("wrapStream emits dropped-tool warnings when the provider omits stream-start", async () => {
    const doStream = vi.fn().mockResolvedValue({
      stream: new ReadableStream({
        start(controller) {
          controller.enqueue({
            type: "finish",
            finishReason: { unified: "stop", raw: "stop" },
            usage: {
              inputTokens: {
                total: 0,
                noCache: undefined,
                cacheRead: undefined,
                cacheWrite: undefined,
              },
              outputTokens: { total: 0, text: undefined, reasoning: undefined },
            },
          });
          controller.close();
        },
      }),
    });

    const result = await wrapStream({
      protocol: dummyProtocol(),
      doStream,
      doGenerate: vi.fn(),
      params: {
        providerOptions: {
          toolCallMiddleware: {
            _internal: {
              originalTools: [{ name: "op", inputSchema: '{"type":"object"}' }],
              droppedProviderTools: ["web_search"],
            },
          },
        },
      },
    });

    const parts = await convertReadableStreamToArray(result.stream);
    expect(parts[0]).toMatchObject({
      type: "stream-start",
      warnings: [
        expect.objectContaining({
          type: "unsupported",
          feature: "provider tool web_search",
        }),
      ],
    });
    expect(parts[1]).toMatchObject({ type: "finish" });
  });

  it("wrapStream does not duplicate extraWarnings when another chunk arrives before stream-start", async () => {
    const doStream = vi.fn().mockResolvedValue({
      stream: new ReadableStream({
        start(controller) {
          controller.enqueue({ type: "raw", rawValue: { event: "ping" } });
          controller.enqueue({ type: "stream-start", warnings: [] });
          controller.enqueue({
            type: "finish",
            finishReason: { unified: "stop", raw: "stop" },
            usage: {
              inputTokens: {
                total: 0,
                noCache: undefined,
                cacheRead: undefined,
                cacheWrite: undefined,
              },
              outputTokens: { total: 0, text: undefined, reasoning: undefined },
            },
          });
          controller.close();
        },
      }),
    });

    const result = await wrapStream({
      protocol: dummyProtocol(),
      doStream,
      doGenerate: vi.fn(),
      params: {
        providerOptions: {
          toolCallMiddleware: {
            _internal: {
              originalTools: [{ name: "op", inputSchema: '{"type":"object"}' }],
              droppedProviderTools: ["web_search"],
            },
          },
        },
      },
    });

    const parts = await convertReadableStreamToArray(result.stream);
    const streamStarts = parts.filter((p) => p.type === "stream-start");
    expect(streamStarts).toHaveLength(1);
    expect(streamStarts[0]).toMatchObject({
      type: "stream-start",
      warnings: [
        expect.objectContaining({
          type: "unsupported",
          feature: "provider tool web_search",
        }),
      ],
    });
  });

  it("wrapStream preserves provider stream-start warnings without duplicating extraWarnings after a leading chunk", async () => {
    const providerWarning = {
      type: "other" as const,
      message: "provider note",
    };
    const doStream = vi.fn().mockResolvedValue({
      stream: new ReadableStream({
        start(controller) {
          controller.enqueue({ type: "raw", rawValue: { event: "ping" } });
          controller.enqueue({
            type: "stream-start",
            warnings: [providerWarning],
          });
          controller.close();
        },
      }),
    });

    const result = await wrapStream({
      protocol: dummyProtocol(),
      doStream,
      doGenerate: vi.fn(),
      params: {
        providerOptions: {
          toolCallMiddleware: {
            _internal: {
              originalTools: [{ name: "op", inputSchema: '{"type":"object"}' }],
              droppedProviderTools: ["web_search"],
            },
          },
        },
      },
    });

    const parts = await convertReadableStreamToArray(result.stream);
    const allWarnings = parts
      .filter((p) => p.type === "stream-start")
      .flatMap((p) => (p as { warnings: unknown[] }).warnings);
    expect(allWarnings).toEqual([
      expect.objectContaining({
        type: "unsupported",
        feature: "provider tool web_search",
      }),
      providerWarning,
    ]);
  });

  it("wrapStream emits dropped-tool warnings on flush when the stream produces zero chunks", async () => {
    const doStream = vi.fn().mockResolvedValue({
      stream: new ReadableStream({
        start(controller) {
          controller.close();
        },
      }),
    });

    const result = await wrapStream({
      protocol: dummyProtocol(),
      doStream,
      doGenerate: vi.fn(),
      params: {
        providerOptions: {
          toolCallMiddleware: {
            _internal: {
              originalTools: [{ name: "op", inputSchema: '{"type":"object"}' }],
              droppedProviderTools: ["web_search"],
            },
          },
        },
      },
    });

    const parts = await convertReadableStreamToArray(result.stream);
    expect(parts).toEqual([
      {
        type: "stream-start",
        warnings: [
          expect.objectContaining({
            type: "unsupported",
            feature: "provider tool web_search",
          }),
        ],
      },
    ]);
  });
});
