import type {
  LanguageModelV4FunctionTool,
  LanguageModelV4StreamPart,
} from "@ai-sdk/provider";
import { generateToolCallId } from "../../utils/primitives/id";
import {
  createFlushTextHandler,
  extractToolNames,
  safeToolCallMetadataError,
  safeToolCallMetadataText,
} from "../../utils/primitives/protocol-utils";
import { isSideChannelStreamPart } from "../../utils/streaming/side-channel-stream-part";
import {
  emitBufferedToolInputProgressDelta,
  emitFailedBufferedToolInputLifecycle,
  emitFinalizedBufferedToolInputLifecycle,
  enqueueToolInputEndAndCall,
  isPrototypeSensitiveToolCallInputError,
  shouldEmitRawToolCallTextOnError,
  stringifyToolInputWithSchema,
} from "../../utils/streaming/tool-input-streaming";
import { findPotentialPartialToolTagStart } from "../../utils/xml/xml-tool-tag-scanner";
import type { ParserOptions } from "../protocol-interface";
import type { YamlBodyScan } from "./body-scanner";
import { YamlBodyScanner } from "./body-scanner";
import { findForeignBlockHoldStart } from "./foreign-recovery";
import {
  buildSchemaPropNameSet,
  parseYamlContent,
  parseYamlContentForStreamProgress,
  safeYamlFailureCause,
  YAML_BLOCK_SCALAR_HEADER_RE,
} from "./parsing";
import { createYamlStreamForeignBlocks } from "./stream-foreign-blocks";
import { findEarliestYamlToolTag } from "./tag-finding";

interface ActiveYamlToolCall {
  emittedInput: string;
  hasEmittedStart: boolean;
  name: string;
  pendingToolInputParts: LanguageModelV4StreamPart[];
  /** Finds where the body ends; `buffer` holds the body from index 0. */
  scanner: YamlBodyScanner | null;
  toolCallId: string;
}

export function createYamlXmlStreamParser({
  tools,
  options,
}: {
  tools: LanguageModelV4FunctionTool[];
  options?: ParserOptions;
}): TransformStream<LanguageModelV4StreamPart, LanguageModelV4StreamPart> {
  const toolNames = extractToolNames(tools);
  const toolNameSet: ReadonlySet<string> = new Set(toolNames);

  let buffer = "";
  let currentToolCall: ActiveYamlToolCall | null = null;
  let currentTextId: string | null = null;
  let hasEmittedTextStart = false;

  const flushText = createFlushTextHandler(
    () => currentTextId,
    (newId: string | null) => {
      currentTextId = newId;
    },
    () => hasEmittedTextStart,
    (value: boolean) => {
      hasEmittedTextStart = value;
    }
  );

  const foreignBlocks = createYamlStreamForeignBlocks({
    getBuffer: () => buffer,
    setBuffer: (value) => {
      buffer = value;
    },
    flushText,
    toolNames,
    tools,
  });
  /**
   * Set at finish when a held foreign block did not recover: its next tool
   * tag is parsed as a yaml-xml call, as generate does.
   */
  let parseNextToolTagInForeignBlock = false;

  const reportStreamToolCallFailure = (params: {
    bufferedParts: LanguageModelV4StreamPart[];
    controller: TransformStreamDefaultController<LanguageModelV4StreamPart>;
    dropReason: string;
    endInputOnError: boolean;
    errorDetail: Record<string, unknown>;
    hideBufferedInputOnError?: boolean;
    id: string;
    message: string;
    rawToolCallText: string;
    toolName: string;
  }): void => {
    const emitRawFallback = shouldEmitRawToolCallTextOnError(options);
    emitFailedBufferedToolInputLifecycle({
      bufferedParts: params.bufferedParts,
      controller: params.controller,
      id: params.id,
      emitRawToolCallTextOnError: emitRawFallback,
      endInputOnError: params.endInputOnError,
      hideBufferedInputOnError: params.hideBufferedInputOnError,
      rawToolCallText: params.rawToolCallText,
      emitRawText: (rawText) => {
        flushText(params.controller, rawText);
      },
    });
    options?.onError?.(params.message, {
      toolCall: safeToolCallMetadataText(params.rawToolCallText),
      toolName: params.toolName,
      toolCallId: params.id,
      dropReason: params.dropReason,
      ...params.errorDetail,
    });
  };

  const emitToolInputProgress = (
    _controller: TransformStreamDefaultController<LanguageModelV4StreamPart>,
    toolContent: string
  ) => {
    if (!currentToolCall || YAML_BLOCK_SCALAR_HEADER_RE.test(toolContent)) {
      return;
    }
    const toolCall = currentToolCall;
    const parsedArgs = parseYamlContentForStreamProgress(toolContent);
    if (parsedArgs === null) {
      return;
    }
    let fullInput: string;
    try {
      fullInput = stringifyToolInputWithSchema({
        toolName: toolCall.name,
        args: parsedArgs,
        tools,
      });
    } catch {
      return;
    }
    if (fullInput === "{}" && toolContent.trim().length === 0) {
      return;
    }
    emitBufferedToolInputProgressDelta({
      enqueue: (part) => {
        toolCall.pendingToolInputParts.push(part);
      },
      id: toolCall.toolCallId,
      state: toolCall,
      fullInput,
    });
  };

  /**
   * Parses a finished body and emits the call, or reports why it was
   * dropped. `failure` describes a body whose closing tag never came.
   */
  const processToolCallEnd = (
    controller: TransformStreamDefaultController<LanguageModelV4StreamPart>,
    toolContent: string,
    toolName: string,
    toolCallId: string,
    failure?: { message: string; rawToolCallText: string }
  ) => {
    const original =
      failure?.rawToolCallText ?? `<${toolName}>${toolContent}</${toolName}>`;
    const message =
      failure?.message ?? "Could not parse streaming YAML tool call";
    const result = parseYamlContent(
      toolContent,
      buildSchemaPropNameSet(toolName, tools)
    );
    flushText(controller);
    const fail = (
      dropReason: string,
      errorDetail: Record<string, unknown>,
      hideBufferedInputOnError?: boolean
    ) => {
      reportStreamToolCallFailure({
        bufferedParts: currentToolCall?.pendingToolInputParts ?? [],
        controller,
        dropReason,
        endInputOnError: currentToolCall?.hasEmittedStart === true,
        errorDetail,
        hideBufferedInputOnError,
        id: toolCallId,
        message,
        rawToolCallText: original,
        toolName,
      });
    };
    if (!result.ok) {
      fail(failure ? "unfinished-tool-call" : "malformed-tool-call-body", {
        cause: safeYamlFailureCause(result.failure, original),
      });
      return;
    }
    let finalInput: string;
    try {
      finalInput = stringifyToolInputWithSchema({
        toolName,
        args: result.value,
        tools,
      });
    } catch (error) {
      fail(
        "malformed-tool-call-body",
        { error: safeToolCallMetadataError(error, original) },
        isPrototypeSensitiveToolCallInputError(error)
      );
      return;
    }
    if (currentToolCall && currentToolCall.toolCallId === toolCallId) {
      emitFinalizedBufferedToolInputLifecycle({
        bufferedParts: currentToolCall.pendingToolInputParts,
        controller,
        id: toolCallId,
        state: currentToolCall,
        toolName,
        finalInput,
        onMismatch: options?.onError,
      });
    } else {
      enqueueToolInputEndAndCall({
        controller,
        id: toolCallId,
        toolName,
        input: finalInput,
      });
    }
  };

  /**
   * A call whose closing tag never came: it ended where another tool tag
   * started (`interrupted`) or where the output ended (`unclosed`). It is
   * emitted only when just the closing tag is missing; a call cut off
   * inside a value is dropped.
   */
  const finalizeUnclosedToolCall = (
    controller: TransformStreamDefaultController<LanguageModelV4StreamPart>,
    toolCall: ActiveYamlToolCall,
    content: string,
    rawToolCallText: string,
    scan: Extract<YamlBodyScan, { kind: "interrupted" | "unclosed" }>
  ) => {
    const { name: toolName, toolCallId } = toolCall;
    const message =
      scan.kind === "interrupted"
        ? "Could not complete streaming YAML tool call: another tool call started before its closing tag."
        : "Could not complete streaming YAML tool call at finish.";
    if (!scan.complete) {
      flushText(controller);
      reportStreamToolCallFailure({
        bufferedParts: toolCall.pendingToolInputParts,
        controller,
        dropReason: "unfinished-tool-call",
        endInputOnError: toolCall.hasEmittedStart,
        errorDetail: {},
        id: toolCallId,
        message,
        rawToolCallText,
        toolName,
      });
      return;
    }
    emitToolInputProgress(controller, content);
    processToolCallEnd(controller, content, toolName, toolCallId, {
      message,
      rawToolCallText,
    });
  };

  /**
   * Advances the open call over `buffer`. Returns true when the call ended
   * (closed or not), so the rest of the buffer is processed as idle text.
   */
  const advanceToolCall = (
    controller: TransformStreamDefaultController<LanguageModelV4StreamPart>,
    toolCall: ActiveYamlToolCall,
    final: boolean
  ): boolean => {
    const { name: toolName, toolCallId } = toolCall;
    toolCall.scanner ??= new YamlBodyScanner(toolName, toolNameSet);
    const scan = toolCall.scanner.scan(buffer, final);
    if (scan.kind === "pending") {
      emitToolInputProgress(
        controller,
        buffer.slice(0, toolCall.scanner.safeContentEnd(buffer))
      );
      return false;
    }

    const content = buffer.slice(0, scan.contentEnd);
    if (scan.kind === "closed") {
      emitToolInputProgress(controller, content);
      buffer = buffer.slice(scan.closeEnd);
      processToolCallEnd(controller, content, toolName, toolCallId);
    } else {
      const rawToolCallText =
        scan.kind === "interrupted"
          ? `<${toolName}>${content}`
          : `<${toolName}>${buffer}`;
      buffer = scan.kind === "interrupted" ? buffer.slice(scan.contentEnd) : "";
      finalizeUnclosedToolCall(
        controller,
        toolCall,
        content,
        rawToolCallText,
        scan
      );
    }
    currentToolCall = null;
    return true;
  };

  const flushSafeText = (
    controller: TransformStreamDefaultController<LanguageModelV4StreamPart>
  ): void => {
    if (buffer.length === 0) {
      return;
    }
    const holds = [
      findPotentialPartialToolTagStart(buffer, toolNames),
      findForeignBlockHoldStart(buffer),
    ].filter((value): value is number => value != null);
    const holdFrom = holds.length > 0 ? Math.min(...holds) : null;
    if (holdFrom == null) {
      flushText(controller, buffer);
      buffer = "";
      return;
    }
    if (holdFrom > 0) {
      flushText(controller, buffer.slice(0, holdFrom));
      buffer = buffer.slice(holdFrom);
    }
  };

  const handleNewToolTag = (
    controller: TransformStreamDefaultController<LanguageModelV4StreamPart>,
    tagIndex: number,
    tagName: string,
    selfClosing: boolean,
    tagLength: number
  ): void => {
    if (tagIndex > 0) {
      flushText(controller, buffer.slice(0, tagIndex));
    }

    flushText(controller);

    if (selfClosing) {
      buffer = buffer.slice(tagIndex + tagLength);
      const toolCallId = generateToolCallId();
      currentToolCall = {
        name: tagName,
        toolCallId,
        emittedInput: "",
        hasEmittedStart: true,
        pendingToolInputParts: [],
        scanner: null,
      };
      controller.enqueue({
        type: "tool-input-start",
        id: toolCallId,
        toolName: tagName,
      });
      processToolCallEnd(controller, "", tagName, toolCallId);
      currentToolCall = null;
    } else {
      const startTag = `<${tagName}>`;
      buffer = buffer.slice(tagIndex + startTag.length);
      currentToolCall = {
        name: tagName,
        toolCallId: generateToolCallId(),
        emittedInput: "",
        hasEmittedStart: true,
        pendingToolInputParts: [],
        scanner: null,
      };
      controller.enqueue({
        type: "tool-input-start",
        id: currentToolCall.toolCallId,
        toolName: tagName,
      });
    }
  };

  const processIdleBuffer = (
    controller: TransformStreamDefaultController<LanguageModelV4StreamPart>
  ): boolean => {
    if (foreignBlocks.tryConsume(controller)) {
      return true;
    }

    const tag = findEarliestYamlToolTag(buffer, toolNames);
    if (tag === null) {
      flushSafeText(controller);
      return false;
    }
    const { index, name, selfClosing, length: tagLength } = tag;

    const heldFrom = parseNextToolTagInForeignBlock
      ? null
      : foreignBlocks.openBlockStartBefore(index);
    parseNextToolTagInForeignBlock = false;
    if (heldFrom !== null) {
      if (heldFrom > 0) {
        flushText(controller, buffer.slice(0, heldFrom));
        buffer = buffer.slice(heldFrom);
      }
      return false;
    }

    handleNewToolTag(controller, index, name, selfClosing, tagLength);
    return true;
  };

  const processBuffer = (
    controller: TransformStreamDefaultController<LanguageModelV4StreamPart>,
    final: boolean
  ) => {
    while (true) {
      if (currentToolCall) {
        if (!advanceToolCall(controller, currentToolCall, final)) {
          break;
        }
      } else if (!processIdleBuffer(controller)) {
        break;
      }
    }
  };

  const finishBuffer = (
    controller: TransformStreamDefaultController<LanguageModelV4StreamPart>
  ) => {
    processBuffer(controller, true);
    while (buffer && !foreignBlocks.recoverHeldAtFinish(controller)) {
      parseNextToolTagInForeignBlock = true;
      processBuffer(controller, true);
    }
    foreignBlocks.salvageAtFinish(controller);
  };

  return new TransformStream({
    transform(chunk, controller) {
      if (chunk.type === "finish") {
        finishBuffer(controller);
        flushText(controller);
        controller.enqueue(chunk);
        return;
      }

      if (chunk.type === "text-start" || chunk.type === "text-end") {
        return;
      }

      if (isSideChannelStreamPart(chunk)) {
        controller.enqueue(chunk);
        return;
      }

      if (chunk.type !== "text-delta") {
        if (!currentToolCall && buffer) {
          flushText(controller, buffer);
          buffer = "";
        }
        controller.enqueue(chunk);
        return;
      }

      const textContent = (chunk as unknown as { delta?: string }).delta ?? "";
      buffer += textContent;
      processBuffer(controller, false);
    },
    flush(controller) {
      finishBuffer(controller);
      if (currentTextId && hasEmittedTextStart) {
        controller.enqueue({
          type: "text-end",
          id: currentTextId,
        });
        hasEmittedTextStart = false;
        currentTextId = null;
      }
    },
  });
}
