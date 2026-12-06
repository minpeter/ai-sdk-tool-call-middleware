import type {
  LanguageModelV4Content,
  LanguageModelV4FunctionTool,
} from "@ai-sdk/provider";
import { generateToolCallId } from "../../utils/primitives/id";
import {
  safeToolCallMetadataError,
  safeToolCallMetadataText,
} from "../../utils/primitives/protocol-utils";
import { recoverMarkupOnlyForeignToolCalls } from "../../utils/recovery/generated-text-json-recovery";
import { toolCallTextHasPrototypeSensitiveKey } from "../../utils/security/prototype-sensitive-keys";
import { stringifyToolInputWithSchema } from "../../utils/streaming/tool-input-streaming";
import type { ParserOptions } from "../protocol-interface";
import type { Qwen3CoderParsedCall } from "./call-parsing";
import {
  extractQwen3CoderToolNameFromMarkup,
  findImplicitCallOpenIndices,
  parseQwen3CoderToolParserToolCallSegment,
  parseSingleFunctionCallXml,
  splitImplicitCallAndTail,
} from "./call-parsing";
import {
  CALL_BLOCK_RE,
  SALVAGE_MARKUP_ONLY_TEXT_REGEX,
  stripLeadingToolCallCloseTags,
  stripTrailingToolCallCloseTags,
  TOOL_CALL_BLOCK_RE,
  TOOL_CALL_CLOSE_RE,
} from "./call-syntax";
import {
  cdataMaskedLower,
  maskCdataSections,
  matchAllOutsideCdata,
} from "./cdata";
import { emitTextWithSensitiveStandaloneParamDrops } from "./sensitive-standalone-param";

const TRUNCATED_CALL_MESSAGE =
  "Dropped a qwen3CoderProtocol tool call cut off inside a parameter at the end of output; keeping original text.";

export function parseQwen3CoderGeneratedText({
  text,
  tools,
  options,
}: {
  text: string;
  tools: LanguageModelV4FunctionTool[];
  options?: ParserOptions;
}): LanguageModelV4Content[] {
  const processedElements: LanguageModelV4Content[] = [];

  /**
   * A call the output ends inside of (cut inside a parameter) is dropped,
   * not run with a partial value; its markup stays as text, like any call
   * that cannot be processed. The stream parser drops it at finish too.
   */
  const emitTruncatedCallAsText = (raw: string, toolName: string) => {
    options?.onError?.(TRUNCATED_CALL_MESSAGE, {
      toolCall: safeToolCallMetadataText(raw),
      toolName,
      toolCallId: generateToolCallId(),
      dropReason: "unfinished-tool-call",
    });
    if (!toolCallTextHasPrototypeSensitiveKey(raw)) {
      processedElements.push({ type: "text", text: raw });
    }
  };

  const emitToolCalls = (
    calls: Qwen3CoderParsedCall[],
    fallbackText: string
  ) => {
    for (const call of calls) {
      if (call.truncated) {
        // A lone call's raw text is the whole fallback (with its wrapper).
        emitTruncatedCallAsText(
          calls.length === 1 ? fallbackText : (call.raw ?? fallbackText),
          call.toolName
        );
        continue;
      }
      processedElements.push({
        type: "tool-call",
        toolCallId: generateToolCallId(),
        toolName: call.toolName,
        input: stringifyToolInputWithSchema({
          tools,
          toolName: call.toolName,
          args: call.args,
        }),
      });
    }
  };

  const emitToolCallParseFailureAsText = (
    raw: string,
    message: string,
    toolName: string | null | undefined,
    error?: unknown
  ) => {
    options?.onError?.(message, {
      toolCall: safeToolCallMetadataText(raw),
      toolName: toolName ?? undefined,
      toolCallId: generateToolCallId(),
      dropReason: "malformed-tool-call-body",
      ...(error === undefined
        ? {}
        : { error: safeToolCallMetadataError(error, raw) }),
    });
    if (toolCallTextHasPrototypeSensitiveKey(raw)) {
      return;
    }
    processedElements.push({ type: "text", text: raw });
  };

  const tryEmitToolCalls = (
    calls: Qwen3CoderParsedCall[],
    fallbackText: string,
    message: string
  ): boolean => {
    try {
      emitToolCalls(calls, fallbackText);
      return true;
    } catch (error) {
      emitToolCallParseFailureAsText(
        fallbackText,
        message,
        calls[0]?.toolName,
        error
      );
      return false;
    }
  };

  const pushText = (value: string) => {
    if (value.length === 0) {
      return;
    }
    processedElements.push({ type: "text", text: value });
  };

  const pushRecoveredTrailingText = (value: string, raw: string) => {
    const trailingText = stripTrailingToolCallCloseTags(
      stripLeadingToolCallCloseTags(value)
    );
    if (trailingText.length === 0) {
      return;
    }
    if (toolCallTextHasPrototypeSensitiveKey(trailingText)) {
      const droppedBoundedSpan = emitTextWithSensitiveStandaloneParamDrops({
        text: trailingText,
        emitText: pushText,
        onSensitiveText: (sensitiveText) => {
          options?.onError?.("Dropped sensitive qwen3CoderProtocol text.", {
            toolCall: safeToolCallMetadataText(sensitiveText),
            toolName: extractQwen3CoderToolNameFromMarkup(raw) ?? undefined,
            toolCallId: generateToolCallId(),
            dropReason: "sensitive-tool-call-trailing-text",
          });
        },
      });
      if (droppedBoundedSpan) {
        return;
      }
      options?.onError?.("Dropped sensitive qwen3CoderProtocol text.", {
        toolCall: safeToolCallMetadataText(raw),
        toolName: extractQwen3CoderToolNameFromMarkup(raw) ?? undefined,
        toolCallId: generateToolCallId(),
        dropReason: "sensitive-tool-call-trailing-text",
      });
      return;
    }
    pushText(trailingText);
  };

  const tryEmitToolCallSegment = (
    segment: string,
    fallbackText: string = segment,
    atEnd = false
  ): boolean => {
    const parsedCalls = parseQwen3CoderToolParserToolCallSegment(
      segment,
      tools,
      { atEnd }
    );
    if (!parsedCalls) {
      const foreignCalls = recoverMarkupOnlyForeignToolCalls(
        segment,
        tools,
        SALVAGE_MARKUP_ONLY_TEXT_REGEX
      );
      if (foreignCalls && foreignCalls.length > 0) {
        processedElements.push(...foreignCalls);
        return true;
      }
      emitToolCallParseFailureAsText(
        fallbackText,
        "Could not process qwen3CoderProtocol XML tool call; keeping original text.",
        extractQwen3CoderToolNameFromMarkup(segment)
      );
      return false;
    }
    return tryEmitToolCalls(
      parsedCalls,
      fallbackText,
      "Could not process qwen3CoderProtocol XML tool call; keeping original text."
    );
  };

  const emitWrapperlessCallParseFailureAsText = (raw: string) => {
    emitToolCallParseFailureAsText(
      raw,
      "Could not process qwen3CoderProtocol <function> call; keeping original text.",
      extractQwen3CoderToolNameFromMarkup(raw)
    );
  };

  const tryParseCallBlocksWithoutWrapperByImplicitStarts = (
    sourceText: string,
    starts: number[],
    atEnd: boolean
  ): boolean => {
    let index = 0;
    for (let i = 0; i < starts.length; i += 1) {
      const startIndex = starts[i] ?? -1;
      if (startIndex < 0) {
        continue;
      }
      const endIndex = starts[i + 1] ?? sourceText.length;

      const leadingText = sourceText.slice(index, startIndex);
      pushRecoveredTrailingText(leadingText, leadingText);

      const full = sourceText.slice(startIndex, endIndex);
      const { callContent, trailingText } = splitImplicitCallAndTail(
        full,
        tools
      );
      // The last block at the end of output is parsed whole, so a value
      // bounded by trailing markup (`</tool_call>`) is not taken as cut off.
      const blockAtEnd = atEnd && i === starts.length - 1;
      const parsed = parseSingleFunctionCallXml(
        blockAtEnd ? full : callContent,
        null,
        tools,
        { atEnd: blockAtEnd }
      );
      if (parsed) {
        if (
          tryEmitToolCalls(
            [parsed],
            full,
            "Could not process qwen3CoderProtocol <function> call; keeping original text."
          ) &&
          !parsed.truncated
        ) {
          pushRecoveredTrailingText(trailingText, full);
        }
      } else {
        emitWrapperlessCallParseFailureAsText(full);
      }

      index = endIndex;
    }

    const trailingText = sourceText.slice(index);
    pushRecoveredTrailingText(trailingText, trailingText);
    return true;
  };

  const tryParseCallBlocksWithoutWrapperByMatches = (
    sourceText: string,
    matches: Array<{ index: number; text: string }>,
    atEnd: boolean
  ): boolean => {
    let index = 0;
    for (const match of matches) {
      const full = match.text;
      const startIndex = match.index;
      if (!full || startIndex < 0) {
        continue;
      }

      pushTextOrImplicitCalls(sourceText.slice(index, startIndex), false);

      const parsed = parseSingleFunctionCallXml(full, null, tools);
      if (parsed) {
        tryEmitToolCalls(
          [parsed],
          full,
          "Could not process qwen3CoderProtocol <function> call; keeping original text."
        );
      } else {
        emitWrapperlessCallParseFailureAsText(full);
      }
      index = startIndex + full.length;
    }

    pushTextOrImplicitCalls(sourceText.slice(index), atEnd);
    return true;
  };

  // Text around closed call blocks: unclosed calls in it (a model that
  // omitted `</function>`) end at the next opener, as in the stream parser.
  const pushTextOrImplicitCalls = (segment: string, atEnd: boolean) => {
    const starts = findImplicitCallOpenIndices(cdataMaskedLower(segment));
    if (starts.length > 0) {
      tryParseCallBlocksWithoutWrapperByImplicitStarts(segment, starts, atEnd);
      return;
    }
    pushRecoveredTrailingText(segment, segment);
  };

  // vLLM reference (qwen3CoderProtocol): fallback extraction still attempts to
  // parse when XML wrapper tags are missing (raw output starts with <function=...>).
  // https://github.com/vllm-project/vllm/blob/f13e86d8ddf81c638bacce6f8876cf6acf421d58/vllm/tool_parsers/qwen3coder_tool_parser.py#L271-L289
  // https://github.com/vllm-project/vllm/blob/f13e86d8ddf81c638bacce6f8876cf6acf421d58/tests/tool_parsers/test_qwen3coder_tool_parser.py#L356-L377
  // `atEnd`: the source text ends where the model output ends, so its last
  // call can be cut off inside a parameter (see emitTruncatedCallAsText).
  const tryParseCallBlocksWithoutWrapperText = (
    sourceText: string,
    atEnd: boolean
  ): boolean => {
    const matches = matchAllOutsideCdata(sourceText, CALL_BLOCK_RE);
    if (matches.length > 0) {
      return tryParseCallBlocksWithoutWrapperByMatches(
        sourceText,
        matches,
        atEnd
      );
    }

    const starts = findImplicitCallOpenIndices(cdataMaskedLower(sourceText));
    if (starts.length === 0) {
      return false;
    }
    return tryParseCallBlocksWithoutWrapperByImplicitStarts(
      sourceText,
      starts,
      atEnd
    );
  };

  const pushTextOrParseWrapperlessCalls = (segment: string, atEnd = false) => {
    if (segment.length === 0) {
      return;
    }
    if (!tryParseCallBlocksWithoutWrapperText(segment, atEnd)) {
      pushRecoveredTrailingText(segment, segment);
    }
  };

  // vLLM reference (qwen3CoderProtocol): allow trailing, incomplete <tool_call>
  // blocks ("<tool_call>...$"), and still attempt best-effort parsing.
  // https://github.com/vllm-project/vllm/blob/f13e86d8ddf81c638bacce6f8876cf6acf421d58/vllm/tool_parsers/qwen3coder_tool_parser.py#L55-L61
  // A trailing `<tool_call>` the output ends inside of, closed so the segment
  // parser accepts it; its last call may be cut off (atEnd).
  const tryEmitUnterminatedToolCallSegment = (trailing: string) => {
    const closed = TOOL_CALL_CLOSE_RE.test(maskCdataSections(trailing));
    tryEmitToolCallSegment(
      closed ? trailing : `${trailing}</tool_call>`,
      trailing,
      !closed
    );
  };

  const handleCompleteToolCallRemainder = (remainder: string) => {
    if (!remainder) {
      return;
    }
    const lowerRemainder = cdataMaskedLower(remainder);
    const trailingIndex = lowerRemainder.indexOf("<tool_call");
    if (trailingIndex === -1) {
      pushTextOrParseWrapperlessCalls(remainder, true);
      return;
    }

    pushTextOrParseWrapperlessCalls(remainder.slice(0, trailingIndex));
    tryEmitUnterminatedToolCallSegment(remainder.slice(trailingIndex));
  };

  const tryParseCompleteToolCallBlocks = (): boolean => {
    const matches = matchAllOutsideCdata(text, TOOL_CALL_BLOCK_RE);
    if (matches.length === 0) {
      return false;
    }

    let index = 0;
    for (const match of matches) {
      const full = match.text;
      const startIndex = match.index;
      if (!full || startIndex < 0) {
        continue;
      }

      pushTextOrParseWrapperlessCalls(text.slice(index, startIndex));
      tryEmitToolCallSegment(full);
      index = startIndex + full.length;
    }

    handleCompleteToolCallRemainder(text.slice(index));
    return true;
  };

  const tryParseIncompleteToolCall = (): boolean => {
    const lowerText = cdataMaskedLower(text);
    const startIndex = lowerText.indexOf("<tool_call");
    if (startIndex === -1) {
      return false;
    }

    pushTextOrParseWrapperlessCalls(text.slice(0, startIndex));
    tryEmitUnterminatedToolCallSegment(text.slice(startIndex));
    return true;
  };

  const tryParseCallBlocksWithoutWrapper = (): boolean =>
    tryParseCallBlocksWithoutWrapperText(text, true);

  const tryParseSingleFunctionCall = (): boolean => {
    const lowerText = cdataMaskedLower(text);
    const startIndex = lowerText.indexOf("<function");
    if (startIndex === -1) {
      return false;
    }

    const leadingText = stripTrailingToolCallCloseTags(
      text.slice(0, startIndex)
    );
    pushRecoveredTrailingText(leadingText, leadingText);
    const trailing = stripLeadingToolCallCloseTags(text.slice(startIndex));
    const parsed = parseSingleFunctionCallXml(trailing, null, tools, {
      atEnd: true,
    });
    if (!parsed) {
      emitWrapperlessCallParseFailureAsText(trailing);
      return true;
    }

    tryEmitToolCalls(
      [parsed],
      trailing,
      "Could not process qwen3CoderProtocol <function> call; keeping original text."
    );
    return true;
  };

  if (tryParseCompleteToolCallBlocks()) {
    return processedElements;
  }
  if (tryParseIncompleteToolCall()) {
    return processedElements;
  }
  if (tryParseCallBlocksWithoutWrapper()) {
    return processedElements;
  }
  if (tryParseSingleFunctionCall()) {
    return processedElements;
  }

  if (text.length === 0) {
    return [{ type: "text", text }];
  }
  pushRecoveredTrailingText(text, text);
  return processedElements;
}
