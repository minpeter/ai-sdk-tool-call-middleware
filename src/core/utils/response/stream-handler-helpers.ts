import type {
  LanguageModelV4Content,
  LanguageModelV4StreamPart,
  LanguageModelV4ToolCall,
  LanguageModelV4Usage,
} from "@ai-sdk/provider";
import { generateToolCallId } from "../primitives/id";

const ZERO_USAGE: LanguageModelV4Usage = {
  inputTokens: {
    total: 0,
    noCache: undefined,
    cacheRead: undefined,
    cacheWrite: undefined,
  },
  outputTokens: {
    total: 0,
    text: undefined,
    reasoning: undefined,
  },
};

export function createRawTextBlockTracker() {
  const blocks: string[][] = [];
  const openBlocksById = new Map<string, string[]>();
  let anonymousBlock: string[] | null = null;

  const getOrCreateBlock = (id: string | null): string[] => {
    if (id !== null) {
      const existing = openBlocksById.get(id);
      if (existing) {
        return existing;
      }
      const created: string[] = [];
      blocks.push(created);
      openBlocksById.set(id, created);
      return created;
    }
    if (!anonymousBlock) {
      anonymousBlock = [];
      blocks.push(anonymousBlock);
    }
    return anonymousBlock;
  };

  return {
    record(part: LanguageModelV4StreamPart): void {
      if (part.type === "text-start") {
        const block: string[] = [];
        blocks.push(block);
        if (typeof part.id === "string" && part.id.length > 0) {
          openBlocksById.set(part.id, block);
        } else {
          anonymousBlock = block;
        }
        return;
      }
      if (part.type === "text-delta") {
        const id =
          typeof part.id === "string" && part.id.length > 0 ? part.id : null;
        getOrCreateBlock(id).push(part.delta);
        return;
      }
      if (part.type === "text-end") {
        if (typeof part.id === "string" && part.id.length > 0) {
          openBlocksById.delete(part.id);
        } else {
          anonymousBlock = null;
        }
      }
    },
    joinBlocks(): string {
      return blocks.map((chunks) => chunks.join("")).join("\n\n");
    },
  };
}

export function enqueueReasoningContent(
  controller: ReadableStreamDefaultController<LanguageModelV4StreamPart>,
  content: LanguageModelV4Content[] | undefined
): void {
  for (const part of content ?? []) {
    if (part.type !== "reasoning") {
      continue;
    }
    const id = generateToolCallId();
    controller.enqueue({
      type: "reasoning-start",
      id,
      ...(part.providerMetadata
        ? { providerMetadata: part.providerMetadata }
        : {}),
    });
    if (part.text.length > 0) {
      controller.enqueue({ type: "reasoning-delta", id, delta: part.text });
    }
    controller.enqueue({ type: "reasoning-end", id });
  }
}

export function enqueueResponseMetadata(
  controller: ReadableStreamDefaultController<LanguageModelV4StreamPart>,
  response: { id?: string; timestamp?: Date; modelId?: string } | undefined
): void {
  const { id, timestamp, modelId } = response ?? {};
  if (id === undefined && timestamp === undefined && modelId === undefined) {
    return;
  }
  controller.enqueue({
    type: "response-metadata",
    ...(id === undefined ? {} : { id }),
    ...(timestamp === undefined ? {} : { timestamp }),
    ...(modelId === undefined ? {} : { modelId }),
  });
}

export function enqueueValidatedToolCall(
  controller: ReadableStreamDefaultController<LanguageModelV4StreamPart>,
  toolCall: LanguageModelV4ToolCall | undefined
): void {
  if (!toolCall) {
    return;
  }
  controller.enqueue({
    type: "tool-input-start",
    id: toolCall.toolCallId,
    toolName: toolCall.toolName,
  });
  if (toolCall.input.length > 0) {
    controller.enqueue({
      type: "tool-input-delta",
      id: toolCall.toolCallId,
      delta: toolCall.input,
    });
  }
  controller.enqueue({
    type: "tool-input-end",
    id: toolCall.toolCallId,
  });
  controller.enqueue(toolCall);
}

export function normalizeUsage(usage: unknown): LanguageModelV4Usage {
  if (!usage || typeof usage !== "object") {
    return ZERO_USAGE;
  }

  const usageRecord = usage as Record<string, unknown>;
  const input = usageRecord.inputTokens;
  const output = usageRecord.outputTokens;
  if (
    input &&
    typeof input === "object" &&
    output &&
    typeof output === "object"
  ) {
    return usage as LanguageModelV4Usage;
  }

  if (typeof input === "number" && typeof output === "number") {
    return {
      inputTokens: {
        total: input,
        noCache: undefined,
        cacheRead: undefined,
        cacheWrite: undefined,
      },
      outputTokens: {
        total: output,
        text: undefined,
        reasoning: undefined,
      },
    };
  }

  return ZERO_USAGE;
}
