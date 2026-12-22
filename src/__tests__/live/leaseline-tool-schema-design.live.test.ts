import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { createOpenAICompatible } from "@ai-sdk/openai-compatible";
import {
  generateText,
  jsonSchema,
  streamText,
  tool,
  wrapLanguageModel,
} from "ai";
import { describe, expect, it } from "vitest";
import {
  hermesToolMiddleware,
  mergeToolCallMiddlewareOptions,
  validateToolCallArguments,
} from "../../index";

const RUN_LIVE = process.env.RUN_LIVE_LEASELINE === "1";
const DEFAULT_LEASELINE_MODELS = [
  "deepseek-v4.1-flash-1017",
  "grok-4.7",
  "solar-pro-4",
  "solar-mini-4.5",
];

const MODELS = (
  process.env.LEASELINE_MODELS ?? DEFAULT_LEASELINE_MODELS.join(",")
)
  .split(",")
  .map((m) => m.trim())
  .filter(Boolean);

const TEST_TIMEOUT_MS = 120_000;

interface LeaselineSettings {
  apiKey: string;
  baseURL: string;
}

function loadLeaselineSettings(): LeaselineSettings {
  const configPath = join(homedir(), ".config", "opencode", "opencode.json");
  const parsed = JSON.parse(readFileSync(configPath, "utf8")) as {
    providers?: {
      leaseline?: {
        settings?: {
          apiKey?: string;
          baseURL?: string;
        };
      };
    };
  };
  const settings = parsed.providers?.leaseline?.settings;
  if (!(settings?.baseURL && settings?.apiKey)) {
    throw new Error(
      "Missing providers.leaseline.settings.{baseURL,apiKey} in ~/.config/opencode/opencode.json"
    );
  }
  return {
    baseURL: settings.baseURL,
    apiKey: settings.apiKey,
  };
}

const SOURCE_SCHEMAS = {
  get_server_time: {
    type: "object",
    properties: {},
    required: [],
    additionalProperties: false,
  },
  update_profile: {
    type: "object",
    properties: {
      userId: { type: "string", minLength: 1 },
      bio: { type: ["string", "null"] },
      theme: { type: "string", enum: ["light", "dark"] },
    },
    required: ["userId", "bio"],
    additionalProperties: false,
  },
  create_shipment: {
    type: "object",
    properties: {
      orderId: { type: "string", pattern: "^ORD-[0-9]{4}$" },
      priority: { type: "string", enum: ["standard", "express"] },
      destination: {
        type: "object",
        properties: {
          city: { type: "string", minLength: 1 },
          postalCode: { type: "string", minLength: 3 },
        },
        required: ["city", "postalCode"],
        additionalProperties: false,
      },
      items: {
        type: "array",
        minItems: 1,
        items: {
          type: "object",
          properties: {
            sku: { type: "string", minLength: 1 },
            quantity: { type: "integer", minimum: 1 },
          },
          required: ["sku", "quantity"],
          additionalProperties: false,
        },
      },
    },
    required: ["orderId", "priority", "destination", "items"],
    additionalProperties: false,
  },
} as const;

type ToolName = keyof typeof SOURCE_SCHEMAS;

function buildTestTools() {
  return {
    get_server_time: tool({
      description:
        "Return the current UTC server timestamp. Takes no arguments.",
      inputSchema: jsonSchema<Record<string, never>>(
        SOURCE_SCHEMAS.get_server_time
      ),
    }),
    update_profile: tool({
      description:
        "Update a user profile. Set bio to null to clear it; omit theme when unchanged.",
      inputSchema: jsonSchema<{
        bio: string | null;
        theme?: "dark" | "light";
        userId: string;
      }>(SOURCE_SCHEMAS.update_profile),
    }),
    create_shipment: tool({
      description:
        "Create a shipment order with destination address and line items.",
      inputSchema: jsonSchema<{
        destination: { city: string; postalCode: string };
        items: Array<{ quantity: number; sku: string }>;
        orderId: string;
        priority: "express" | "standard";
      }>(SOURCE_SCHEMAS.create_shipment),
    }),
  };
}

function assertValidSourceContract(toolName: string, input: unknown) {
  expect(toolName in SOURCE_SCHEMAS).toBe(true);
  const schema = SOURCE_SCHEMAS[toolName as ToolName];
  const validation = validateToolCallArguments(input, schema);
  expect(validation.issues).toEqual([]);
  expect(validation.valid).toBe(true);
}

describe.skipIf(!RUN_LIVE)(
  "live Leaseline API tool-schema-design verification",
  () => {
    const settings = RUN_LIVE ? loadLeaselineSettings() : undefined;
    const provider = settings
      ? createOpenAICompatible({
          name: "leaseline",
          baseURL: settings.baseURL,
          apiKey: settings.apiKey,
        })
      : undefined;

    for (const modelId of MODELS) {
      describe(`model: ${modelId}`, () => {
        const createModel = () => {
          if (!provider) {
            throw new Error("Leaseline provider not initialized");
          }
          return wrapLanguageModel({
            model: provider.chatModel(modelId),
            middleware: hermesToolMiddleware,
          });
        };

        const runGenerate = async (prompt: string) => {
          const errors: Array<{ message: string; metadata?: unknown }> = [];
          const result = await generateText({
            model: createModel(),
            tools: buildTestTools(),
            temperature: 0,
            maxOutputTokens: 1024,
            prompt,
            providerOptions: mergeToolCallMiddlewareOptions(undefined, {
              mode: "force",
              validateToolCalls: "reject",
              onError: (message: string, metadata?: unknown) => {
                errors.push({ message, metadata });
              },
            }),
          });
          return { result, errors };
        };

        const runStream = async (prompt: string) => {
          const errors: Array<{ message: string; metadata?: unknown }> = [];
          const streamErrors: unknown[] = [];
          const toolCalls: Array<{ input: unknown; toolName: string }> = [];
          let text = "";

          const result = streamText({
            model: createModel(),
            tools: buildTestTools(),
            temperature: 0,
            maxOutputTokens: 1024,
            prompt,
            providerOptions: mergeToolCallMiddlewareOptions(undefined, {
              mode: "force",
              validateToolCalls: "reject",
              onError: (message: string, metadata?: unknown) => {
                errors.push({ message, metadata });
              },
            }),
          });

          for await (const part of result.fullStream) {
            if (part.type === "text-delta") {
              text += part.text;
            } else if (part.type === "tool-call") {
              toolCalls.push({ toolName: part.toolName, input: part.input });
            } else if (part.type === "error") {
              streamErrors.push(part.error);
            }
          }

          return { text, toolCalls, errors, streamErrors };
        };

        it(
          "generateText: C01 no-arg tool emits empty closed object",
          async () => {
            const { result, errors } = await runGenerate(
              "What is the current server time? Call get_server_time with no arguments."
            );
            expect(errors).toEqual([]);
            expect(result.toolCalls.length).toBeGreaterThanOrEqual(1);
            const [call] = result.toolCalls;
            expect(call?.toolName).toBe("get_server_time");
            expect(call?.input).toEqual({});
            assertValidSourceContract(call.toolName, call.input);
          },
          TEST_TIMEOUT_MS
        );

        it(
          "generateText: C02-C05 distinguishes explicit null bio vs omitted optional theme",
          async () => {
            const { result, errors } = await runGenerate(
              'Call update_profile for userId "u-42". Explicitly clear bio by setting bio to null, and do not include theme.'
            );
            expect(errors).toEqual([]);
            expect(result.toolCalls.length).toBeGreaterThanOrEqual(1);
            const [call] = result.toolCalls;
            expect(call?.toolName).toBe("update_profile");
            const input = call?.input as Record<string, unknown>;
            expect(input.userId).toBe("u-42");
            expect(input.bio).toBeNull();
            expect(Object.hasOwn(input, "theme")).toBe(false);
            assertValidSourceContract(call.toolName, call.input);
          },
          TEST_TIMEOUT_MS
        );

        it(
          "generateText: routes multi-tool nested object & typed array call",
          async () => {
            const { result, errors } = await runGenerate(
              'Create an express shipment using create_shipment for orderId "ORD-1024" to destination city "Seoul", postalCode "06236", with items: SKU "KB-01" quantity 2, and SKU "MS-09" quantity 1.'
            );
            expect(errors).toEqual([]);
            expect(result.toolCalls.length).toBeGreaterThanOrEqual(1);
            const [call] = result.toolCalls;
            expect(call?.toolName).toBe("create_shipment");
            const input = call?.input as {
              destination: { city: string; postalCode: string };
              items: Array<{ quantity: number; sku: string }>;
              orderId: string;
              priority: string;
            };
            expect(input.orderId).toBe("ORD-1024");
            expect(input.priority).toBe("express");
            expect(input.destination).toEqual({
              city: "Seoul",
              postalCode: "06236",
            });
            expect(input.items).toEqual([
              { sku: "KB-01", quantity: 2 },
              { sku: "MS-09", quantity: 1 },
            ]);
            assertValidSourceContract(call.toolName, call.input);
          },
          TEST_TIMEOUT_MS
        );

        it(
          "generateText: counterfactual negative case emits zero tool calls",
          async () => {
            const { result, errors } = await runGenerate(
              "What is 17 + 25? Reply with only the number and do not call any tool."
            );
            expect(errors).toEqual([]);
            expect(result.toolCalls).toEqual([]);
            expect(result.text).toContain("42");
          },
          TEST_TIMEOUT_MS
        );

        it(
          "streamText: C01 no-arg tool streams cleanly with zero partial leaks",
          async () => {
            const { toolCalls, errors, streamErrors } = await runStream(
              "What is the current server time? Call get_server_time with no arguments."
            );
            expect(streamErrors).toEqual([]);
            expect(errors).toEqual([]);
            expect(toolCalls.length).toBeGreaterThanOrEqual(1);
            expect(toolCalls[0]?.toolName).toBe("get_server_time");
            expect(toolCalls[0]?.input).toEqual({});
            assertValidSourceContract(
              toolCalls[0].toolName,
              toolCalls[0].input
            );
          },
          TEST_TIMEOUT_MS
        );

        it(
          "streamText: C02-C05 optional vs null streams cleanly",
          async () => {
            const { toolCalls, errors, streamErrors } = await runStream(
              'Call update_profile for userId "u-99". Explicitly set bio to null to clear it, and omit theme.'
            );
            expect(streamErrors).toEqual([]);
            expect(errors).toEqual([]);
            expect(toolCalls.length).toBeGreaterThanOrEqual(1);
            expect(toolCalls[0]?.toolName).toBe("update_profile");
            const input = toolCalls[0]?.input as Record<string, unknown>;
            expect(input.userId).toBe("u-99");
            expect(input.bio).toBeNull();
            expect(Object.hasOwn(input, "theme")).toBe(false);
            assertValidSourceContract(
              toolCalls[0].toolName,
              toolCalls[0].input
            );
          },
          TEST_TIMEOUT_MS
        );

        it(
          "streamText: nested object & typed array streams cleanly",
          async () => {
            const { toolCalls, errors, streamErrors } = await runStream(
              'Create a standard shipment using create_shipment for orderId "ORD-2048" to destination city "Busan", postalCode "48058", with 3 units of SKU "HD-77".'
            );
            expect(streamErrors).toEqual([]);
            expect(errors).toEqual([]);
            expect(toolCalls.length).toBeGreaterThanOrEqual(1);
            expect(toolCalls[0]?.toolName).toBe("create_shipment");
            const input = toolCalls[0]?.input as {
              destination: { city: string; postalCode: string };
              items: Array<{ quantity: number; sku: string }>;
              orderId: string;
              priority: string;
            };
            expect(input.orderId).toBe("ORD-2048");
            expect(input.priority).toBe("standard");
            expect(input.destination).toEqual({
              city: "Busan",
              postalCode: "48058",
            });
            expect(input.items).toEqual([{ sku: "HD-77", quantity: 3 }]);
            assertValidSourceContract(
              toolCalls[0].toolName,
              toolCalls[0].input
            );
          },
          TEST_TIMEOUT_MS
        );

        it(
          "streamText: counterfactual negative case streams text with zero tool calls",
          async () => {
            const { text, toolCalls, errors, streamErrors } = await runStream(
              "What is 19 + 23? Reply with only the number and do not call any tool."
            );
            expect(streamErrors).toEqual([]);
            expect(errors).toEqual([]);
            expect(toolCalls).toEqual([]);
            expect(text).toContain("42");
          },
          TEST_TIMEOUT_MS
        );
      });
    }
  }
);
