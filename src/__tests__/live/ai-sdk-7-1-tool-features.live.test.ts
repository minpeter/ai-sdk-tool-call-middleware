import { writeFileSync } from "node:fs";
import {
  experimental_codeModeTool as codeModeTool,
  DIRECT_TOOL_CALL,
} from "@ai-sdk/code-mode";
import { createOpenAICompatible } from "@ai-sdk/openai-compatible";
import type {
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
import { describe, expect, it } from "vitest";
import { z } from "zod";
import {
  glm5ToolMiddleware,
  hermesToolMiddleware,
  morphXmlToolMiddleware,
  qwen3CoderToolMiddleware,
  yamlXmlToolMiddleware,
} from "../../preconfigured-middleware";

// Live compatibility sweep for AI SDK 7.1 tool features (toolSearch +
// deferLoading, cross-turn discovery, code mode) through every text protocol.
// Paid, multi-minute sweep: runs only with LIVE_TESTS=1 and MORPH_API_KEY, so a
// key left in the environment never turns `pnpm test` into a live run.
// Optional: MORPH_MODELS (comma list), LIVE_RESULTS (JSON output path).
const { LIVE_TESTS, MORPH_API_KEY, MORPH_MODELS, LIVE_RESULTS } = process.env;
const MODELS = (
  MORPH_MODELS ??
  "morph-dsv4flash,morph-dsv41flash-1017,morph-dsv4flash-0731,deepseek/deepseek-v4-flash,morph-kimik3,morph-kimik31,morph-kimik3-fast,kimi-latest"
)
  .split(",")
  .map((m) => m.trim())
  .filter(Boolean);

const PROTOCOLS: [string, LanguageModelMiddleware][] = [
  ["hermes", hermesToolMiddleware],
  ["glm5", glm5ToolMiddleware],
  ["qwen3coder", qwen3CoderToolMiddleware],
  ["morph-xml", morphXmlToolMiddleware],
  ["yaml-xml", yamlXmlToolMiddleware],
];

const MARKUP =
  /<tool_call|<function=|<\/?(get_weather|tool_search|code_mode)\b/;
const RUN_TIMEOUT_MS = 180_000;
const GAP_RE = /\b11\b/;
const LT_RE = /[^<]<\s/;
const GENERIC_RE = /\w<\w+>/;
const MAX_OUTPUT_TOKENS = 8192;

/** Innermost spy: what the model itself returned, before protocol parsing. */
interface Raw {
  dsml: boolean;
  finishes: string[];
  lastText: string;
  reasoningOnly: boolean;
}
function rawSpy(): [LanguageModelV4Middleware, Raw] {
  const raw: Raw = {
    dsml: false,
    reasoningOnly: false,
    finishes: [],
    lastText: "",
  };
  const note = (text: string, finish: string, reasoning: boolean) => {
    raw.lastText = text;
    raw.reasoningOnly = reasoning && text.trim() === "";
    raw.finishes.push(finish);
    if (text.includes("DSML")) {
      raw.dsml = true;
    }
  };
  return [
    {
      specificationVersion: "v4",
      wrapGenerate: async ({ doGenerate }) => {
        const r = await doGenerate();
        note(
          r.content.map((c) => (c.type === "text" ? c.text : "")).join(""),
          r.finishReason.unified,
          r.content.some((c) => c.type === "reasoning")
        );
        return r;
      },
      wrapStream: async ({ doStream }) => {
        const r = await doStream();
        let text = "";
        let reasoning = false;
        return {
          ...r,
          stream: r.stream.pipeThrough(
            new TransformStream<
              LanguageModelV4StreamPart,
              LanguageModelV4StreamPart
            >({
              transform(part, c) {
                if (part.type === "text-delta") {
                  text += part.delta;
                }
                if (part.type === "reasoning-delta") {
                  reasoning = true;
                }
                if (part.type === "finish") {
                  note(text, part.finishReason.unified, reasoning);
                }
                c.enqueue(part);
              },
            })
          ),
        };
      },
    },
    raw,
  ];
}
const cause = (raw: Raw) =>
  [
    raw.dsml ? "model emitted native DSML markup" : "",
    raw.reasoningOnly ? "model replied with reasoning only" : "",
    raw.finishes.includes("length") ? "finish=length" : "",
    raw.lastText.trim() === "" ? "model text empty" : "",
  ]
    .filter(Boolean)
    .join(", ") || `raw=${JSON.stringify(raw.lastText.slice(0, 100))}`;

type Steps = StepResult<ToolSet>[];
interface Row {
  error?: string;
  model: string;
  notes: string;
  outcome: string;
  protocol: string;
  scenario: string;
  steps: number;
}

const calls = (steps: Steps) =>
  steps.flatMap((s) => s.toolCalls.map((c) => c.toolName));
const toolErrors = (steps: Steps) =>
  steps.flatMap((s) =>
    s.content
      .filter((p) => p.type === "tool-error")
      .map((p) => String((p as { error: unknown }).error).slice(0, 90))
  );
const finalText = (steps: Steps) => steps.at(-1)?.text ?? "";

function weatherTools() {
  return {
    tool_search: toolSearch(),
    get_weather: tool({
      description: "Get the current weather for a city.",
      deferLoading: true,
      inputSchema: z.object({ city: z.string() }),
      execute: ({ city }) => ({ city, condition: "sunny", celsius: 21 }),
    }),
    get_stock_price: tool({
      description: "Get the latest stock price for a ticker symbol.",
      deferLoading: true,
      inputSchema: z.object({ ticker: z.string() }),
      execute: ({ ticker }) => ({ ticker, price: 101.5 }),
    }),
  };
}

function weatherRan(steps: Steps, city: string) {
  return steps.some((s) =>
    s.toolResults.some(
      (r) =>
        r.toolName === "get_weather" &&
        JSON.stringify(r.input).toLowerCase().includes(city)
    )
  );
}

function classifySearch(steps: Steps, city: string, raw: Raw) {
  const seq = calls(steps);
  const errs = toolErrors(steps);
  const text = finalText(steps);
  const notes = `calls=[${seq.join(">")}]${errs.length ? ` errors=${errs.join(" | ")}` : ""}`;
  if (weatherRan(steps, city)) {
    const path = seq.indexOf("tool_search") === -1 ? "direct" : "searched";
    return {
      outcome: errs.length ? `PASS (${path}, recovered)` : `PASS (${path})`,
      notes,
    };
  }
  if (MARKUP.test(text)) {
    return {
      outcome: "FAIL: markup leaked as text",
      notes: `${notes} cause=${cause(raw)} text=${JSON.stringify(text.slice(0, 100))}`,
    };
  }
  if (text.trim() === "") {
    return {
      outcome: "FAIL: empty response",
      notes: `${notes} cause=${cause(raw)}`,
    };
  }
  return {
    outcome: "FAIL: no weather call",
    notes: `${notes} cause=${cause(raw)} text=${JSON.stringify(text.slice(0, 100))}`,
  };
}

async function runSearch(
  model: string,
  protocol: string,
  mw: LanguageModelMiddleware,
  morph: ReturnType<typeof createOpenAICompatible>
) {
  const rows: Row[] = [];
  const [spy, raw] = rawSpy();
  const opts = {
    model: wrapLanguageModel({
      model: morph.chatModel(model),
      middleware: [mw, spy],
    }),
    tools: weatherTools(),
    stopWhen: isStepCount(6),
    maxOutputTokens: MAX_OUTPUT_TOKENS,
    abortSignal: AbortSignal.timeout(RUN_TIMEOUT_MS),
  };
  const first: ModelMessage[] = [
    {
      role: "user",
      content:
        "What's the weather in Seoul right now? Use your tools; search for a suitable tool first if you need one.",
    },
  ];
  const r1 = await generateText({ ...opts, messages: first });
  rows.push({
    model,
    protocol,
    scenario: "toolSearch+defer",
    steps: r1.steps.length,
    ...classifySearch(r1.steps, "seoul", raw),
  });
  Object.assign(raw, {
    dsml: false,
    reasoningOnly: false,
    finishes: [],
    lastText: "",
  });

  const r2 = await generateText({
    ...opts,
    abortSignal: AbortSignal.timeout(RUN_TIMEOUT_MS),
    messages: [
      ...first,
      // responseMessages is every step's messages; response.messages is only the last step.
      ...r1.responseMessages,
      { role: "user", content: "And what about Busan?" },
    ],
  });
  rows.push({
    model,
    protocol,
    scenario: "next-turn",
    steps: r2.steps.length,
    ...classifySearch(r2.steps, "busan", raw),
  });
  return rows;
}

async function runCodeMode(
  model: string,
  protocol: string,
  mw: LanguageModelMiddleware,
  morph: ReturnType<typeof createOpenAICompatible>,
  mode: "generate" | "stream"
) {
  const [spy, raw] = rawSpy();
  const opts = {
    model: wrapLanguageModel({
      model: morph.chatModel(model),
      middleware: [mw, spy],
    }),
    stopWhen: isStepCount(5),
    maxOutputTokens: MAX_OUTPUT_TOKENS,
    abortSignal: AbortSignal.timeout(RUN_TIMEOUT_MS),
    prompt:
      "Use the code_mode tool (one program) to fetch inventory and demand for product sku_123 and return whether inventory covers demand and the unit gap. Then answer in one sentence.",
    tools: {
      code_mode: codeModeTool(),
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
  const result =
    mode === "generate" ? await generateText(opts) : streamText(opts);
  const steps = (await result.steps) as Steps;
  const seq = calls(steps);
  const errs = toolErrors(steps);
  const codeResults = steps.flatMap((s) =>
    s.toolResults.filter((r) => r.toolName === "code_mode")
  );
  const js = steps
    .flatMap((s) =>
      s.toolCalls
        .filter((c) => c.toolName === "code_mode")
        .map((c) => (c.input as { js?: string }).js ?? "")
    )
    .join("\n");
  const text = finalText(steps);
  const gapSeen =
    GAP_RE.test(JSON.stringify(codeResults.map((r) => r.output))) ||
    GAP_RE.test(text);
  const notes = `calls=[${seq.join(">")}] jsHasLt=${LT_RE.test(js)} jsHasGeneric=${GENERIC_RE.test(js)}${errs.length ? ` errors=${errs.join(" | ")}` : ""}`;
  let outcome: string;
  if (codeResults.length > 0 && gapSeen) {
    outcome = errs.length ? "PASS (recovered)" : "PASS";
  } else if (codeResults.length > 0) {
    outcome = "PARTIAL: ran, gap not reported";
  } else if (MARKUP.test(text)) {
    outcome = "FAIL: markup leaked as text";
  } else if (text.trim() === "") {
    outcome = "FAIL: empty response";
  } else {
    outcome = "FAIL: code_mode not executed";
  }
  return [
    {
      model,
      protocol,
      scenario: `code-mode/${mode}`,
      steps: steps.length,
      outcome,
      notes: outcome.startsWith("PASS")
        ? notes
        : `${notes} cause=${cause(raw)} text=${JSON.stringify(text.slice(0, 100))}`,
    },
  ] satisfies Row[];
}

function describeError(e: unknown): string {
  const last = (e as { lastError?: unknown }).lastError ?? e;
  const { statusCode, responseBody } = last as {
    statusCode?: number;
    responseBody?: string;
  };
  return `${String(e).slice(0, 80)}${statusCode ? ` status=${statusCode}` : ""}${responseBody ? ` body=${responseBody.slice(0, 120)}` : ""}`;
}

async function pool<T>(jobs: (() => Promise<T>)[], size: number) {
  const out: T[] = [];
  let next = 0;
  await Promise.all(
    Array.from({ length: size }, async () => {
      while (next < jobs.length) {
        const job = jobs[next];
        next += 1;
        out.push(await job());
      }
    })
  );
  return out;
}

describe.skipIf(!(LIVE_TESTS === "1" && MORPH_API_KEY))(
  "AI SDK 7.1 tool features against live Morph models",
  () => {
    it("reports outcomes for models × protocols × scenarios", {
      timeout: 60 * 60_000,
    }, async () => {
      const morph = createOpenAICompatible({
        name: "morph",
        baseURL: "https://api.morphllm.com/v1",
        apiKey: MORPH_API_KEY,
      });
      const jobs: (() => Promise<Row[]>)[] = [];
      for (const model of MODELS) {
        for (const [protocol, mw] of PROTOCOLS) {
          const guard =
            (scenario: string, f: () => Promise<Row[]>) => async () => {
              try {
                return await f();
              } catch (e) {
                return [
                  {
                    model,
                    protocol,
                    scenario,
                    steps: 0,
                    outcome: "ERROR",
                    notes: "",
                    error: describeError(e),
                  },
                ];
              }
            };
          jobs.push(
            guard("toolSearch+defer", () =>
              runSearch(model, protocol, mw, morph)
            )
          );
          jobs.push(
            guard("code-mode/generate", () =>
              runCodeMode(model, protocol, mw, morph, "generate")
            )
          );
          jobs.push(
            guard("code-mode/stream", () =>
              runCodeMode(model, protocol, mw, morph, "stream")
            )
          );
        }
      }
      const rows = (await pool(jobs, 3)).flat();
      rows.sort((a, b) =>
        `${a.model}|${a.protocol}|${a.scenario}`.localeCompare(
          `${b.model}|${b.protocol}|${b.scenario}`
        )
      );
      if (LIVE_RESULTS) {
        writeFileSync(LIVE_RESULTS, JSON.stringify(rows, null, 2));
      }
      for (const r of rows) {
        console.log(
          `${r.model.padEnd(28)} ${r.protocol.padEnd(10)} ${r.scenario.padEnd(18)} ${r.outcome.padEnd(34)} ${r.error ?? r.notes}`
        );
      }
      // Report-only: live models are nondeterministic, so individual FAIL rows
      // are findings to read (and LIVE_RESULTS keeps them), not test failures.
      expect(rows.length).toBeGreaterThan(0);
    });
  }
);
