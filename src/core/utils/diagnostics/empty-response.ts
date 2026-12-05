import type {
  LanguageModelV4Content,
  SharedV4ProviderMetadata,
  SharedV4Warning,
} from "@ai-sdk/provider";

/**
 * A tool-enabled call whose raw model output (before protocol parsing) has no
 * visible text, tool call or file.
 *
 * Seen in practice with reasoning models served behind OpenAI-compatible
 * endpoints: the model writes its tool call with native special tokens, and
 * because the middleware sends no `tools`, the server strips those tokens and
 * returns only the reasoning. Nothing reaches the protocol parser. Calls the
 * parser itself drops are not empty responses; they have their own onError
 * diagnostics.
 *
 * Reported through a warning and providerMetadata only, never through onError:
 * onError carries parser diagnostics, and callers (including this repo's
 * benchmark harness) count every onError message as a parser error.
 */
export interface EmptyResponse {
  finishReason: string;
  reasoning: boolean;
}

export function describeEmptyResponse({
  finishReason,
  reasoning,
}: EmptyResponse): string {
  if (finishReason === "length") {
    return `The model returned no text and no tool call before reaching its output limit${reasoning ? " (only reasoning)" : ""}. Raise maxOutputTokens.`;
  }
  return reasoning
    ? `The model returned only reasoning, with no text and no tool call (finish reason: ${finishReason}). Some servers strip a model's native tool-call tokens when no tools are sent; retrying, or a protocol the model follows more reliably, usually helps.`
    : `The model returned no text and no tool call (finish reason: ${finishReason}).`;
}

export function emptyResponseWarning(info: EmptyResponse): SharedV4Warning {
  return { type: "other", message: describeEmptyResponse(info) };
}

/** Marks the response so callers can detect it, e.g. to retry the step. */
export function withEmptyResponseMetadata(
  providerMetadata: SharedV4ProviderMetadata | undefined,
  { finishReason, reasoning }: EmptyResponse
): SharedV4ProviderMetadata {
  return {
    ...providerMetadata,
    toolCallMiddleware: {
      ...providerMetadata?.toolCallMiddleware,
      emptyResponse: { finishReason, reasoning },
    },
  };
}

/** Tolerates results without a finish reason (some mocks and old providers). */
export function finishReasonName(
  finishReason: { unified?: string } | undefined
): string {
  return finishReason?.unified ?? "unknown";
}

/** Pass the provider's raw content, before protocol parsing. */
export function findEmptyResponse(
  content: LanguageModelV4Content[],
  finishReason: string
): EmptyResponse | undefined {
  const hasOutput = content.some(
    (part) =>
      (part.type === "text" && part.text.trim() !== "") ||
      part.type === "tool-call" ||
      part.type === "tool-result" ||
      part.type === "file"
  );
  if (hasOutput) {
    return;
  }
  return {
    finishReason,
    reasoning: content.some(
      (part) => part.type === "reasoning" && part.text.trim() !== ""
    ),
  };
}
