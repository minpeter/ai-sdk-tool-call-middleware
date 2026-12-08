import type {
  JSONSchema7,
  LanguageModelV4Content,
  LanguageModelV4FilePart,
  LanguageModelV4FunctionTool,
  LanguageModelV4Message,
  LanguageModelV4Prompt,
  LanguageModelV4ReasoningPart,
  LanguageModelV4TextPart,
  LanguageModelV4ToolCallPart,
  LanguageModelV4ToolResultPart,
} from "@ai-sdk/provider";
import type { ToolContent, ToolResultPart } from "@ai-sdk/provider-utils";
import type { TCMProtocol } from "./core/protocols/protocol-interface";
import { isProtocolFactory } from "./core/protocols/protocol-interface";
import { extractOnErrorOption } from "./core/utils/diagnostics/on-error";
import { assistantToolCallsToTextContent } from "./core/utils/history/assistant-tool-calls-to-text";
import type { ToolResponsePromptTemplateResult } from "./core/utils/history/tool-role-to-user-message";
import { toolRoleContentToUserTextMessage } from "./core/utils/history/tool-role-to-user-message";
import { createDynamicIfThenElseSchema } from "./core/utils/transport/dynamic-tool-schema";
import type {
  ModelIdentity,
  ToolActivationStrategy,
} from "./core/utils/transport/model-capabilities";
import { shouldBypassToolMiddleware } from "./core/utils/transport/model-capabilities";
import type { ToolCallMiddlewareProviderOptions } from "./core/utils/transport/provider-options";
import {
  mergeMiddlewareInternalState,
  originalToolsSchema,
  setMiddlewareInternalState,
} from "./core/utils/transport/provider-options";

/**
 * Controls where the rendered text tool system prompt is inserted.
 * `standalone-first` prepends a new system turn without merging existing turns.
 */
export type ToolSystemPromptPlacement = "first" | "last" | "standalone-first";

export const DEFAULT_TOOL_SYSTEM_PROMPT_PLACEMENT: ToolSystemPromptPlacement =
  "last";

/**
 * Orthogonal Design Parameter for tool catalog prompt injection (DP2.1).
 * `placement` is exclusive to `"text"` mode so it cannot be combined with
 * multi-message builders at compile time.
 */
export type ToolPromptStrategy =
  | {
      readonly mode: "text";
      readonly placement?: ToolSystemPromptPlacement;
      /**
       * Omit the protocol-specific tool catalog when `toolChoice` is `required`
       * or selects a fixed tool, avoiding grammar conflicts with JSON
       * `responseFormat` constraints.
       */
      readonly suppressForForcedChoice?: boolean;
      readonly template: (tools: LanguageModelV4FunctionTool[]) => string;
    }
  | {
      readonly build: (
        tools: LanguageModelV4FunctionTool[]
      ) => LanguageModelV4Prompt;
      readonly mode: "messages";
      readonly suppressForForcedChoice?: boolean;
    };

/**
 * Orthogonal Design Parameter for multi-turn conversation history encoding (DP2.2).
 * `provider-native` preserves original AI SDK assistant and tool messages.
 */
export type ToolHistoryStrategy =
  | {
      readonly mode: "converted-text";
      readonly toolResponsePromptTemplate?: (
        toolResult: ToolResultPart
      ) => ToolResponsePromptTemplateResult;
    }
  | {
      readonly mode: "provider-native";
    };

const DEFAULT_HISTORY_STRATEGY: ToolHistoryStrategy = {
  mode: "converted-text",
};

/**
 * Build the final prompt by placing or merging the rendered text system prompt.
 */
function buildFinalTextPrompt(
  systemPrompt: string,
  processedPrompt: LanguageModelV4Prompt,
  placement: ToolSystemPromptPlacement
): LanguageModelV4Prompt {
  if (systemPrompt.trim().length === 0) {
    return processedPrompt;
  }

  if (placement === "standalone-first") {
    return [
      {
        role: "system",
        content: systemPrompt,
      },
      ...processedPrompt,
    ];
  }

  const systemIndex = processedPrompt.findIndex((m) => m.role === "system");
  if (systemIndex !== -1) {
    const existing = processedPrompt[systemIndex].content as unknown;
    let existingText = "";
    if (typeof existing === "string") {
      existingText = existing;
    } else if (Array.isArray(existing)) {
      existingText = (existing as { type?: string; text?: string }[])
        .map((p) => (p?.type === "text" ? (p.text ?? "") : ""))
        .filter(Boolean)
        .join("\n");
    } else {
      existingText = String(existing ?? "");
    }

    const mergedContent =
      placement === "first"
        ? `${systemPrompt}\n\n${existingText}`
        : `${existingText}\n\n${systemPrompt}`;

    return processedPrompt.map((m, idx) =>
      idx === systemIndex
        ? {
            ...m,
            content: mergedContent,
          }
        : m
    ) as LanguageModelV4Prompt;
  }
  if (placement === "first") {
    return [
      {
        role: "system",
        content: systemPrompt,
      },
      ...processedPrompt,
    ];
  }
  // placement === 'last'
  return [
    ...processedPrompt,
    {
      role: "system",
      content: systemPrompt,
    },
  ];
}

function applyPromptStrategy(options: {
  forcedToolChoice: boolean;
  functionTools: LanguageModelV4FunctionTool[];
  processedPrompt: LanguageModelV4Prompt;
  promptStrategy: ToolPromptStrategy;
  resolvedProtocol: TCMProtocol;
}): LanguageModelV4Prompt {
  const {
    forcedToolChoice,
    functionTools,
    processedPrompt,
    promptStrategy,
    resolvedProtocol,
  } = options;

  if (promptStrategy.suppressForForcedChoice && forcedToolChoice) {
    return processedPrompt;
  }

  if (promptStrategy.mode === "messages") {
    const leadingMessages = promptStrategy.build(functionTools);
    return leadingMessages.length > 0
      ? [...leadingMessages, ...processedPrompt]
      : processedPrompt;
  }

  const systemPrompt = resolvedProtocol.formatTools({
    tools: functionTools,
    toolSystemPromptTemplate: promptStrategy.template,
  });
  return buildFinalTextPrompt(
    systemPrompt,
    processedPrompt,
    promptStrategy.placement ?? DEFAULT_TOOL_SYSTEM_PROMPT_PLACEMENT
  );
}

interface TransformParamsInput {
  prompt?: LanguageModelV4Prompt;
  providerOptions?: ToolCallMiddlewareProviderOptions;
  toolChoice?: { type: string; toolName?: string };
  tools?: Array<LanguageModelV4FunctionTool | { type: string }>;
}

/**
 * Build base return parameters with isolated middleware internal transport state.
 */
function buildBaseReturnParams(
  params: TransformParamsInput,
  finalPrompt: LanguageModelV4Prompt,
  functionTools: LanguageModelV4FunctionTool[]
) {
  const droppedProviderTools = (params.tools ?? [])
    .filter((t) => t.type !== "function")
    .map((t) => {
      const named = t as { name?: unknown; id?: unknown };
      if (typeof named.name === "string") {
        return named.name;
      }
      return typeof named.id === "string" ? named.id : "unknown";
    });

  return {
    ...params,
    prompt: finalPrompt,
    tools: [] as never[],
    toolChoice: undefined,
    providerOptions: setMiddlewareInternalState(params.providerOptions, {
      originalTools: originalToolsSchema.encode(functionTools),
      ...(droppedProviderTools.length > 0 ? { droppedProviderTools } : {}),
    }),
  };
}

function findProviderDefinedTool(
  tools: Array<LanguageModelV4FunctionTool | { type: string }>,
  selectedToolName: string
) {
  return tools.find((t) => {
    if (t.type === "function") {
      return false;
    }
    const anyTool = t as unknown as { id?: string; name?: string };
    return anyTool.id === selectedToolName || anyTool.name === selectedToolName;
  });
}

function handleToolChoiceTool(
  params: TransformParamsInput,
  baseReturnParams: ReturnType<typeof buildBaseReturnParams>
) {
  const selectedToolName = params.toolChoice?.toolName;
  if (!selectedToolName) {
    throw new Error("Tool name is required for 'tool' toolChoice type.");
  }

  const providerDefinedMatch = findProviderDefinedTool(
    params.tools ?? [],
    selectedToolName
  );
  if (providerDefinedMatch) {
    throw new Error(
      "Provider-defined tools are not supported by this middleware. Please use custom tools."
    );
  }

  const selectedTool = (params.tools ?? []).find(
    (t): t is LanguageModelV4FunctionTool =>
      t.type === "function" &&
      (t as LanguageModelV4FunctionTool).name === selectedToolName
  );

  if (!selectedTool) {
    throw new Error(
      `Tool with name '${selectedToolName}' not found in params.tools.`
    );
  }

  return {
    ...baseReturnParams,
    responseFormat: {
      type: "json" as const,
      schema: {
        type: "object",
        properties: {
          name: {
            const: selectedTool.name,
          },
          arguments: selectedTool.inputSchema,
        },
        required: ["name", "arguments"],
      } as JSONSchema7,
      name: selectedTool.name,
      description:
        typeof selectedTool.description === "string"
          ? selectedTool.description
          : undefined,
    },
    providerOptions: mergeMiddlewareInternalState(
      baseReturnParams.providerOptions,
      {
        toolChoice: {
          type: "tool" as const,
          toolName: selectedTool.name,
        },
      }
    ),
  };
}

function handleToolChoiceRequired(
  params: TransformParamsInput,
  baseReturnParams: ReturnType<typeof buildBaseReturnParams>,
  functionTools: LanguageModelV4FunctionTool[]
) {
  if (!params.tools || params.tools.length === 0) {
    throw new Error(
      "Tool choice type 'required' is set, but no tools are provided in params.tools."
    );
  }
  if (functionTools.length === 0) {
    throw new Error(
      "Tool choice type 'required' is set, but no function tools are provided. Provider-defined tools are not supported by this middleware."
    );
  }

  return {
    ...baseReturnParams,
    responseFormat: {
      type: "json" as const,
      schema: createDynamicIfThenElseSchema(functionTools),
    },
    providerOptions: mergeMiddlewareInternalState(
      baseReturnParams.providerOptions,
      {
        toolChoice: { type: "required" as const },
      }
    ),
  };
}

export function transformParams<
  TParams extends TransformParamsInput = TransformParamsInput,
>({
  params,
  protocol,
  promptStrategy,
  historyStrategy = DEFAULT_HISTORY_STRATEGY,
  activation,
  model,
}: {
  params: TParams;
  protocol: TCMProtocol | (() => TCMProtocol);
  promptStrategy: ToolPromptStrategy;
  historyStrategy?: ToolHistoryStrategy;
  activation?: ToolActivationStrategy;
  model?: ModelIdentity;
}) {
  let normalizedPrompt: LanguageModelV4Message[];
  if (Array.isArray(params.prompt)) {
    normalizedPrompt = params.prompt;
  } else if (params.prompt) {
    normalizedPrompt = [params.prompt];
  } else {
    normalizedPrompt = [];
  }

  if (
    shouldBypassToolMiddleware({
      activation,
      model,
      providerOptions: params.providerOptions,
    })
  ) {
    return {
      ...params,
      prompt: normalizedPrompt,
      toolChoice: params.toolChoice as TParams extends {
        toolChoice?: infer TChoice;
      }
        ? TChoice
        : undefined,
      providerOptions: setMiddlewareInternalState(params.providerOptions, {
        bypassed: true,
      }),
    };
  }

  const resolvedProtocol = isProtocolFactory(protocol) ? protocol() : protocol;

  const functionTools = (params.tools ?? []).filter(
    (t): t is LanguageModelV4FunctionTool => t.type === "function"
  );

  const processedPrompt =
    historyStrategy.mode === "provider-native"
      ? normalizedPrompt
      : convertToolPrompt(
          normalizedPrompt,
          resolvedProtocol,
          historyStrategy.toolResponsePromptTemplate,
          extractOnErrorOption(params.providerOptions)
        );

  if (params.toolChoice?.type === "none") {
    // 'none' means the model must not call tools on this step. Tool-call
    // history retains its selected representation, but no tool definitions
    // are injected and the wrap handlers skip tool-call parsing entirely.
    return {
      ...params,
      prompt: processedPrompt,
      tools: [] as never[],
      toolChoice: undefined,
      providerOptions: setMiddlewareInternalState(params.providerOptions, {
        toolChoice: { type: "none" as const },
      }),
    };
  }

  const forcedToolChoice =
    params.toolChoice?.type === "tool" ||
    params.toolChoice?.type === "required";

  const finalPrompt = applyPromptStrategy({
    forcedToolChoice,
    functionTools,
    processedPrompt,
    promptStrategy,
    resolvedProtocol,
  });

  const baseReturnParams = buildBaseReturnParams(
    params,
    finalPrompt,
    functionTools
  );

  if (params.toolChoice?.type === "tool") {
    return handleToolChoiceTool(params, baseReturnParams);
  }

  if (params.toolChoice?.type === "required") {
    return handleToolChoiceRequired(params, baseReturnParams, functionTools);
  }

  return baseReturnParams;
}

function processMessage(
  message: LanguageModelV4Prompt[number],
  resolvedProtocol: TCMProtocol,
  providerOptions?: {
    onError?: (message: string, metadata?: Record<string, unknown>) => void;
  },
  toolResponsePromptTemplate?: (
    toolResult: ToolResultPart
  ) => ToolResponsePromptTemplateResult
): LanguageModelV4Prompt[number] {
  if (message.role === "assistant") {
    const condensedContent = assistantToolCallsToTextContent({
      content: message.content as LanguageModelV4Content[],
      protocol: resolvedProtocol,
      conversionOptions: {
        onError: providerOptions?.onError,
      },
    });

    return {
      role: "assistant" as const,
      content: condensedContent as Array<
        | LanguageModelV4TextPart
        | LanguageModelV4FilePart
        | LanguageModelV4ReasoningPart
        | LanguageModelV4ToolCallPart
        | LanguageModelV4ToolResultPart
      >,
    };
  }
  if (message.role === "tool") {
    if (!toolResponsePromptTemplate) {
      throw new Error(
        'toolResponsePromptTemplate is required when processing messages with role "tool". ' +
          "This parameter is optional for other roles but is required here so tool-result content can be " +
          "converted into a prompt. Ensure your middleware or transform configuration passes a toolResponsePromptTemplate " +
          "when tool message processing is enabled."
      );
    }

    return toolRoleContentToUserTextMessage({
      toolContent: message.content as ToolContent,
      toolResponsePromptTemplate,
    });
  }

  return message;
}

function isAllTextContent(content: unknown): boolean {
  if (!Array.isArray(content)) {
    return false;
  }
  return (content as { type: string }[]).every(
    (c: { type: string }) => c?.type === "text"
  );
}

function joinTextContent(content: { text: string }[]): string {
  return content.map((c) => c.text).join("\n");
}

function createCondensedMessage(role: string, joinedText: string) {
  if (role === "system") {
    return {
      role: "system" as const,
      content: joinedText,
    };
  }

  return {
    role: role as "assistant" | "user",
    content: [
      {
        type: "text" as const,
        text: joinedText,
      },
    ],
  };
}

function condenseTextContent(
  processedPrompt: LanguageModelV4Prompt
): LanguageModelV4Prompt {
  for (let i = 0; i < processedPrompt.length; i += 1) {
    const msg = processedPrompt[i] as unknown as {
      role: string;
      content: unknown;
    };

    if (!Array.isArray(msg.content)) {
      continue;
    }

    const shouldCondense =
      isAllTextContent(msg.content) && msg.content.length > 1;
    if (shouldCondense) {
      const joinedText = joinTextContent(msg.content as { text: string }[]);
      processedPrompt[i] = createCondensedMessage(msg.role, joinedText);
    }
  }
  return processedPrompt;
}

function mergeConsecutiveUserMessages(
  processedPrompt: LanguageModelV4Prompt
): LanguageModelV4Prompt {
  for (let i = processedPrompt.length - 1; i > 0; i -= 1) {
    const current = processedPrompt[i];
    const prev = processedPrompt[i - 1];
    if (current.role === "user" && prev.role === "user") {
      if (
        !(isAllTextContent(prev.content) && isAllTextContent(current.content))
      ) {
        continue;
      }

      const prevContent = prev.content
        .map((c) => (c.type === "text" ? c.text : ""))
        .join("\n");
      const currentContent = current.content
        .map((c) => (c.type === "text" ? c.text : ""))
        .join("\n");
      processedPrompt[i - 1] = {
        role: "user",
        content: [{ type: "text", text: `${prevContent}\n${currentContent}` }],
      };
      processedPrompt.splice(i, 1);
    }
  }
  return processedPrompt;
}

function convertToolPrompt(
  prompt: LanguageModelV4Message[],
  resolvedProtocol: TCMProtocol,
  toolResponsePromptTemplate?: (
    toolResult: ToolResultPart
  ) => ToolResponsePromptTemplateResult,
  providerOptions?: {
    onError?: (message: string, metadata?: Record<string, unknown>) => void;
  }
): LanguageModelV4Message[] {
  let processedPrompt = prompt.map((message: LanguageModelV4Message) =>
    processMessage(
      message,
      resolvedProtocol,
      providerOptions,
      toolResponsePromptTemplate
    )
  );

  processedPrompt = condenseTextContent(processedPrompt);
  processedPrompt = mergeConsecutiveUserMessages(processedPrompt);
  return processedPrompt as LanguageModelV4Prompt;
}
