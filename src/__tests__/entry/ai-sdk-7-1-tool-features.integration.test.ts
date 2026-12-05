import {
  experimental_codeModeTool as codeModeTool,
  DIRECT_TOOL_CALL,
} from "@ai-sdk/code-mode";
import type {
  LanguageModelV4CallOptions,
  LanguageModelV4Middleware,
  LanguageModelV4StreamPart,
} from "@ai-sdk/provider";
import type {
  LanguageModelMiddleware,
  ModelMessage,
  StepResult,
  ToolSet,
} from "ai";
import {
  generateText,
  isStepCount,
  streamText,
  tool,
  toolSearch,
  wrapLanguageModel,
} from "ai";
import { MockLanguageModelV4 } from "ai/test";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { glm5SystemPromptTemplate } from "../../core/prompts/glm5-prompt";
import { glm5Protocol } from "../../core/protocols/glm5/protocol";
import { hermesProtocol } from "../../core/protocols/hermes/protocol";
import { morphXmlProtocol } from "../../core/protocols/morph-xml/protocol";
import type { TCMProtocol } from "../../core/protocols/protocol-interface";
import { qwen3CoderProtocol } from "../../core/protocols/qwen3coder/protocol";
import { yamlXmlProtocol } from "../../core/protocols/yaml-xml/protocol";
import {
  glm5ToolMiddleware,
  hermesToolMiddleware,
  morphXmlToolMiddleware,
  qwen3CoderToolMiddleware,
  yamlXmlToolMiddleware,
} from "../../preconfigured-middleware";
import { createToolMiddleware } from "../../tool-call-middleware";
import { stopFinishReason, zeroUsage } from "../test-helpers";

// AI SDK 7.1 tool features through every text protocol: toolSearch with
// deferLoading (tools change between steps), a follow-up turn where the
// discovered tool is gone again, and code mode (a TypeScript program as a
// string argument).

type Mode = "generate" | "stream";
type Steps = StepResult<ToolSet>[];

const asProtocol = (p: unknown): TCMProtocol =>
  (typeof p === "function" ? (p as () => TCMProtocol)() : p) as TCMProtocol;

const PROTOCOLS: {
  name: string;
  middleware: LanguageModelMiddleware;
  protocol: TCMProtocol;
  raw: (js: string) => string;
}[] = [
  {
    name: "hermes",
    middleware: hermesToolMiddleware,
    protocol: asProtocol(hermesProtocol()),
    raw: (js) =>
      `<tool_call>${JSON.stringify({ name: "code_mode", arguments: { js } })}</tool_call>`,
  },
  {
    name: "glm5",
    middleware: glm5ToolMiddleware,
    protocol: asProtocol(glm5Protocol()),
    raw: (js) =>
      `<tool_call>code_mode\n<arg_key>js</arg_key>\n<arg_value>${js}</arg_value>\n</tool_call>`,
  },
  {
    name: "qwen3coder",
    middleware: qwen3CoderToolMiddleware,
    protocol: asProtocol(qwen3CoderProtocol),
    raw: (js) =>
      `<tool_call>\n<function=code_mode>\n<parameter=js>\n${js}\n</parameter>\n</function>\n</tool_call>`,
  },
  {
    name: "morph-xml",
    middleware: morphXmlToolMiddleware,
    protocol: asProtocol(morphXmlProtocol({})),
    raw: (js) => `<code_mode>\n<js>${js}</js>\n</code_mode>`,
  },
  {
    name: "yaml-xml",
    middleware: yamlXmlToolMiddleware,
    protocol: asProtocol(yamlXmlProtocol({})),
    raw: (js) =>
      `<code_mode>\njs: |\n${js
        .split("\n")
        .map((line) => `  ${line}`)
        .join("\n")}\n</code_mode>`,
  },
];

const formatCall = (protocol: TCMProtocol, toolName: string, input: unknown) =>
  protocol.formatToolCall({
    type: "tool-call",
    toolCallId: "call",
    toolName,
    input: JSON.stringify(input),
  });

/** A model that replays `outputs` (one per call), in 5-character chunks when streaming. */
function scriptedModel(outputs: string[]) {
  const calls: LanguageModelV4CallOptions[] = [];
  const next = (options: LanguageModelV4CallOptions) => {
    calls.push(options);
    return outputs[Math.min(calls.length - 1, outputs.length - 1)] ?? "";
  };
  const model = new MockLanguageModelV4({
    doGenerate: (options) =>
      Promise.resolve({
        content: [{ type: "text", text: next(options) }],
        finishReason: stopFinishReason,
        usage: zeroUsage,
        warnings: [],
      }),
    doStream: (options) => {
      const text = next(options);
      return Promise.resolve({
        stream: new ReadableStream<LanguageModelV4StreamPart>({
          start(controller) {
            controller.enqueue({ type: "stream-start", warnings: [] });
            controller.enqueue({ type: "text-start", id: "t" });
            for (let i = 0; i < text.length; i += 5) {
              controller.enqueue({
                type: "text-delta",
                id: "t",
                delta: text.slice(i, i + 5),
              });
            }
            controller.enqueue({ type: "text-end", id: "t" });
            controller.enqueue({
              type: "finish",
              finishReason: stopFinishReason,
              usage: zeroUsage,
            });
            controller.close();
          },
        }),
      });
    },
  });
  return { model, calls };
}

const systemText = (options: LanguageModelV4CallOptions | undefined) =>
  (options?.prompt ?? [])
    .filter((message) => message.role === "system")
    .map((message) => message.content)
    .join("\n");

async function run<TOOLS extends ToolSet>(
  mode: Mode,
  options: Parameters<typeof generateText<TOOLS>>[0]
): Promise<{ steps: Steps; messages: ModelMessage[] }> {
  if (mode === "generate") {
    const result = await generateText(options);
    return {
      steps: result.steps as unknown as Steps,
      messages: result.response.messages,
    };
  }
  const result = streamText(
    options as unknown as Parameters<typeof streamText<TOOLS>>[0]
  );
  return {
    steps: (await result.steps) as unknown as Steps,
    messages: (await result.response).messages,
  };
}

const toolErrors = (steps: Steps) =>
  steps.flatMap((step) =>
    step.content
      .filter((part) => part.type === "tool-error")
      .map((part) => String((part as { error: unknown }).error))
  );

function forecastTools() {
  return {
    tool_search: toolSearch(),
    get_forecast: tool({
      description: "Get the current forecast for a city.",
      deferLoading: true,
      inputSchema: z.object({ city: z.string() }),
      execute: ({ city }) => `Sunny in ${city}`,
    }),
  };
}

const PROGRAM = [
  "const [inv, demand] = await Promise.all([",
  '  tools.getInventory({ productId: "sku_123" }),',
  '  tools.getDemand({ productId: "sku_123" }),',
  "]);",
  "const gap: Array<number> = [inv.availableUnits - demand.requestedUnits];",
  "// covered when demand < inventory && gap > 0",
  // biome-ignore lint/suspicious/noTemplateCurlyInString: model-written TypeScript source
  "return { ok: gap[0] > 0 && demand.requestedUnits < 100, note: `gap=${gap[0]}` };",
].join("\n");

// Markup-looking code that XML-style parsers have to keep as text.
const TRICKY_PROGRAM = [
  'const close = "</" + "div>";',
  "const php = '<?php';",
  "// <!-- not a comment, <!b either",
  "if (a <b) { return 1; }",
  "return [a <b, close.length, php.length];",
].join("\n");

function codeModeOptions(
  model: MockLanguageModelV4,
  middleware: LanguageModelMiddleware | LanguageModelMiddleware[],
  toolDiscovery: "description" | "conversation" = "description"
) {
  return {
    model: wrapLanguageModel({ model, middleware }),
    prompt: "Compare inventory and demand for sku_123.",
    stopWhen: isStepCount(4),
    tools: {
      code_mode: codeModeTool({ toolDiscovery }),
      getInventory: tool({
        description: "Get available inventory for a product.",
        inputSchema: z.object({ productId: z.string() }),
        execute: ({ productId }) => ({ productId, availableUnits: 42 }),
      }),
      getDemand: tool({
        description: "Get requested units for a product.",
        inputSchema: z.object({ productId: z.string() }),
        execute: ({ productId }) => ({ productId, requestedUnits: 31 }),
      }),
    },
    experimental_toolCallers: {
      getInventory: ["code_mode", DIRECT_TOOL_CALL],
      getDemand: ["code_mode"],
    } as const,
  };
}

describe("AI SDK 7.1 tool features through the text protocols", () => {
  for (const { name, middleware, protocol, raw } of PROTOCOLS) {
    for (const mode of ["generate", "stream"] as const) {
      describe(`${name}/${mode}`, () => {
        it("follows toolSearch discovery of a deferred tool", async () => {
          const { model, calls } = scriptedModel([
            formatCall(protocol, "tool_search", { query: "forecast city" }),
            formatCall(protocol, "get_forecast", { city: "Seoul" }),
            "It is sunny in Seoul.",
          ]);
          const { steps } = await run(mode, {
            model: wrapLanguageModel({ model, middleware }),
            prompt: "Forecast for Seoul?",
            stopWhen: isStepCount(5),
            tools: forecastTools(),
          });

          expect(systemText(calls[0])).toContain("tool_search");
          expect(systemText(calls[0])).not.toContain("get_forecast");
          expect(systemText(calls[1])).toContain("get_forecast");
          expect(steps.map((s) => s.toolCalls.map((c) => c.toolName))).toEqual([
            ["tool_search"],
            ["get_forecast"],
            [],
          ]);
          expect(steps[1]?.toolResults[0]?.output).toBe("Sunny in Seoul");
          expect(steps.at(-1)?.text).toBe("It is sunny in Seoul.");
          expect(toolErrors(steps)).toEqual([]);
        });

        it("handles a follow-up turn that calls the no-longer-discovered tool", async () => {
          const first = scriptedModel([
            formatCall(protocol, "tool_search", { query: "forecast city" }),
            formatCall(protocol, "get_forecast", { city: "Seoul" }),
            "Sunny.",
          ]);
          const turn1 = await run(mode, {
            model: wrapLanguageModel({ model: first.model, middleware }),
            prompt: "Forecast for Seoul?",
            stopWhen: isStepCount(5),
            tools: forecastTools(),
          });
          const followUp = formatCall(protocol, "get_forecast", {
            city: "Busan",
          });
          const second = scriptedModel([followUp, "Busan too."]);
          const { steps } = await run(mode, {
            model: wrapLanguageModel({ model: second.model, middleware }),
            messages: [
              { role: "user", content: "Forecast for Seoul?" },
              ...turn1.messages,
              { role: "user", content: "And Busan?" },
            ],
            stopWhen: isStepCount(4),
            tools: forecastTools(),
          });

          // History conversion never needs the missing tool's definition.
          expect(systemText(second.calls[0])).not.toContain("get_forecast");
          const errors = toolErrors(steps);
          if (name === "hermes" || name === "qwen3coder") {
            // Same as a native provider: the AI SDK rejects the call and the
            // model gets another step to search again.
            expect(errors[0]).toContain("unavailable tool 'get_forecast'");
            expect(steps.at(-1)?.text).toBe("Busan too.");
          } else if (name === "glm5") {
            // Fails closed by default (see surfaceUndeclaredToolCalls below).
            expect(steps.flatMap((s) => s.toolCalls)).toEqual([]);
            expect(steps.at(-1)?.text).toBe("");
          } else {
            // XML tags only match declared tools, so the markup stays text.
            expect(steps.flatMap((s) => s.toolCalls)).toEqual([]);
            expect(steps.at(-1)?.text).toContain("get_forecast");
          }
        });

        for (const variant of ["formatted", "raw"] as const) {
          it(`keeps markup-looking code exact (${variant} model output)`, async () => {
            const output =
              variant === "formatted"
                ? formatCall(protocol, "code_mode", { js: TRICKY_PROGRAM })
                : raw(TRICKY_PROGRAM);
            const { model } = scriptedModel([output, "Done."]);
            const { steps } = await run(
              mode,
              codeModeOptions(model, middleware)
            );

            const call = steps[0]?.toolCalls[0];
            expect(call?.toolName).toBe("code_mode");
            expect(
              (call?.input as { js?: string } | undefined)?.js?.trimEnd()
            ).toBe(TRICKY_PROGRAM);
          });

          it(`runs a code-mode program (${variant} model output)`, async () => {
            const output =
              variant === "formatted"
                ? formatCall(protocol, "code_mode", { js: PROGRAM })
                : raw(PROGRAM);
            const { model } = scriptedModel([output, "Covered."]);
            const { steps } = await run(
              mode,
              codeModeOptions(model, middleware)
            );

            const call = steps[0]?.toolCalls[0];
            expect(call?.toolName).toBe("code_mode");
            expect(
              (call?.input as { js?: string } | undefined)?.js?.trimEnd()
            ).toBe(PROGRAM);
            expect(steps[0]?.toolResults[0]?.output).toEqual({
              ok: true,
              note: "gap=11",
            });
            expect(toolErrors(steps)).toEqual([]);
          });
        }
      });
    }
  }

  it("glm5 surfaceUndeclaredToolCalls lets the AI SDK reject the call so the model can recover", async () => {
    const protocol = asProtocol(glm5Protocol());
    // glm5ToolMiddleware's configuration with the option turned on.
    const middleware = createToolMiddleware({
      protocol: glm5Protocol({ surfaceUndeclaredToolCalls: true }),
      promptStrategy: {
        mode: "text",
        template: glm5SystemPromptTemplate,
        placement: "standalone-first",
        suppressForForcedChoice: true,
      },
      historyStrategy: { mode: "provider-native" },
    });
    const { model } = scriptedModel([
      formatCall(protocol, "get_forecast", { city: "Busan" }),
      formatCall(protocol, "tool_search", { query: "forecast" }),
      formatCall(protocol, "get_forecast", { city: "Busan" }),
      "Sunny in Busan.",
    ]);
    const { steps } = await run("generate", {
      model: wrapLanguageModel({ model, middleware }),
      prompt: "And Busan?",
      stopWhen: isStepCount(5),
      tools: forecastTools(),
    });

    expect(toolErrors(steps)[0]).toContain("unavailable tool 'get_forecast'");
    expect(steps.map((s) => s.toolCalls.map((c) => c.toolName))).toEqual([
      ["get_forecast"],
      ["tool_search"],
      ["get_forecast"],
      [],
    ]);
    expect(steps.at(-1)?.text).toBe("Sunny in Busan.");
  });

  it("only exposes code-mode-only tools through the code tool", async () => {
    let seen: string[] = [];
    const spy: LanguageModelV4Middleware = {
      specificationVersion: "v4",
      transformParams: ({ params }) => {
        seen = (params.tools ?? []).map((t) => t.name);
        return Promise.resolve(params);
      },
    };
    const { model, calls } = scriptedModel(["No tools needed."]);
    await run("generate", codeModeOptions(model, [spy, hermesToolMiddleware]));

    expect(seen).toEqual(["code_mode", "getInventory"]);
    expect(systemText(calls[0])).toContain("declare const tools");
  });

  it("passes the code-mode conversation catalog through as a user message", async () => {
    const protocol = asProtocol(morphXmlProtocol({}));
    const { model, calls } = scriptedModel([
      formatCall(protocol, "code_mode", { js: PROGRAM }),
      "Covered.",
    ]);
    const { steps } = await run(
      "generate",
      codeModeOptions(model, morphXmlToolMiddleware, "conversation")
    );

    expect(JSON.stringify(calls[0]?.prompt)).toContain(
      "Code mode capability update"
    );
    expect(systemText(calls[0])).not.toContain("declare const tools");
    expect(steps[0]?.toolResults[0]?.output).toEqual({
      ok: true,
      note: "gap=11",
    });
  });
});
