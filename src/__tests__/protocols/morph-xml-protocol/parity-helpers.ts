import type {
  LanguageModelV4FunctionTool,
  LanguageModelV4StreamPart,
} from "@ai-sdk/provider";
import { convertReadableStreamToArray } from "@ai-sdk/provider-utils/test";
import { morphXmlProtocol } from "../../../core/protocols/morph-xml/protocol";
import type { ParserOptions } from "../../../core/protocols/protocol-interface";
import {
  pipeWithTransformer,
  stopFinishReason,
  zeroUsage,
} from "../../test-helpers";

export interface ParsedCall {
  input: unknown;
  toolName: string;
}

export interface ModeResult {
  calls: ParsedCall[];
  /** Raw `tool-input-delta` text per tool call id, joined (stream only). */
  deltas: Record<string, string>;
  errors: Array<{ message: string; metadata?: Record<string, unknown> }>;
  /** Raw `tool-call` input strings by id (stream only). */
  inputs: Record<string, string>;
  text: string;
}

export function stringTool(
  name: string,
  ...properties: string[]
): LanguageModelV4FunctionTool {
  return {
    type: "function",
    name,
    inputSchema: {
      type: "object",
      properties: Object.fromEntries(
        properties.map((property) => [property, { type: "string" }])
      ),
      required: properties,
    },
  };
}

/** pi's `edit` tool: `{ path, edits: [{ oldText, newText }] }`. */
export const editTool: LanguageModelV4FunctionTool = {
  type: "function",
  name: "edit",
  inputSchema: {
    type: "object",
    properties: {
      path: { type: "string" },
      edits: {
        type: "array",
        items: {
          type: "object",
          properties: {
            oldText: { type: "string" },
            newText: { type: "string" },
          },
          required: ["oldText", "newText"],
        },
      },
    },
    required: ["path", "edits"],
  },
};

function collectErrors(): {
  errors: ModeResult["errors"];
  onError: NonNullable<ParserOptions["onError"]>;
} {
  const errors: ModeResult["errors"] = [];
  return {
    errors,
    onError: (message, metadata) => {
      errors.push({ message, metadata });
    },
  };
}

export function runGenerate(
  text: string,
  tools: LanguageModelV4FunctionTool[],
  options: Omit<ParserOptions, "onError"> = {}
): ModeResult {
  const { errors, onError } = collectErrors();
  const parts = morphXmlProtocol().parseGeneratedText({
    text,
    tools,
    options: { ...options, onError },
  });
  return {
    calls: parts.flatMap((part) =>
      part.type === "tool-call"
        ? [{ toolName: part.toolName, input: JSON.parse(part.input) }]
        : []
    ),
    deltas: {},
    errors,
    inputs: {},
    text: parts.map((part) => (part.type === "text" ? part.text : "")).join(""),
  };
}

export async function runStream(
  text: string,
  tools: LanguageModelV4FunctionTool[],
  chunkSize: number,
  options: Omit<ParserOptions, "onError"> = {}
): Promise<ModeResult> {
  if (!Number.isSafeInteger(chunkSize) || chunkSize <= 0) {
    // The chunking loop below would never advance.
    throw new RangeError(`chunkSize must be a positive integer: ${chunkSize}`);
  }
  const { errors, onError } = collectErrors();
  const transformer = morphXmlProtocol().createStreamParser({
    tools,
    options: { ...options, onError },
  });
  const rs = new ReadableStream<LanguageModelV4StreamPart>({
    start(controller) {
      for (let i = 0; i < text.length; i += chunkSize) {
        controller.enqueue({
          type: "text-delta",
          id: "t",
          delta: text.slice(i, i + chunkSize),
        });
      }
      controller.enqueue({
        type: "finish",
        finishReason: stopFinishReason,
        usage: zeroUsage,
      });
      controller.close();
    },
  });
  const parts = await convertReadableStreamToArray(
    pipeWithTransformer(rs, transformer)
  );
  const deltas: Record<string, string> = {};
  const inputs: Record<string, string> = {};
  const calls: ParsedCall[] = [];
  let streamedText = "";
  for (const part of parts) {
    if (part.type === "tool-input-delta") {
      deltas[part.id] = (deltas[part.id] ?? "") + part.delta;
    } else if (part.type === "tool-call") {
      inputs[part.toolCallId] = part.input;
      calls.push({ toolName: part.toolName, input: JSON.parse(part.input) });
    } else if (part.type === "text-delta") {
      streamedText += part.delta;
    }
  }
  return { calls, deltas, errors, inputs, text: streamedText };
}

export const STREAM_CHUNK_SIZES = [1, 3, 7, 64, 100_000] as const;
