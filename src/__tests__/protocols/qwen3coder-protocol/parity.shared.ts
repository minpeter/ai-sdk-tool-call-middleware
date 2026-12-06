import type {
  LanguageModelV4FunctionTool,
  LanguageModelV4StreamPart,
} from "@ai-sdk/provider";
import type {
  ParserOptions,
  TCMProtocol,
} from "../../../core/protocols/protocol-interface";
import { runProtocolTextDeltaStream } from "../cross-protocol/tool-input/streaming-events.shared";

export interface ParsedOutput {
  calls: Array<{ toolName: string; input: unknown }>;
  text: string;
}

/** parseGeneratedText, reduced to tool calls (inputs parsed) and joined text. */
export function generateOutput(
  protocol: TCMProtocol,
  text: string,
  tools: LanguageModelV4FunctionTool[],
  options?: ParserOptions
): ParsedOutput {
  const parts = protocol.parseGeneratedText({ text, tools, options });
  return {
    calls: parts.flatMap((part) =>
      part.type === "tool-call"
        ? [{ toolName: part.toolName, input: JSON.parse(part.input) }]
        : []
    ),
    text: parts
      .flatMap((part) => (part.type === "text" ? [part.text] : []))
      .join(""),
  };
}

export function splitIntoChunks(text: string, size: number): string[] {
  const chunks: string[] = [];
  for (let i = 0; i < text.length; i += size) {
    chunks.push(text.slice(i, i + size));
  }
  return chunks;
}

/** The stream parser fed `text` in `chunkSize`-character deltas. */
export async function streamOutput(
  protocol: TCMProtocol,
  text: string,
  tools: LanguageModelV4FunctionTool[],
  chunkSize: number,
  options?: ParserOptions
): Promise<ParsedOutput & { parts: LanguageModelV4StreamPart[] }> {
  const parts = await runProtocolTextDeltaStream({
    protocol,
    tools,
    chunks: splitIntoChunks(text, chunkSize),
    options,
  });
  return {
    parts,
    calls: parts.flatMap((part) =>
      part.type === "tool-call"
        ? [{ toolName: part.toolName, input: JSON.parse(part.input) }]
        : []
    ),
    text: parts
      .flatMap((part) => (part.type === "text-delta" ? [part.delta] : []))
      .join(""),
  };
}

/** Chunk sizes the parity tests replay each raw text with. */
export const PARITY_CHUNK_SIZES = [1, 3, 5, 64] as const;
