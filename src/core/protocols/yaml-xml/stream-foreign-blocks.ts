import type {
  LanguageModelV4FunctionTool,
  LanguageModelV4StreamPart,
} from "@ai-sdk/provider";
import { toolCallTextHasPrototypeSensitiveKey } from "../../utils/security/prototype-sensitive-keys";
import { enqueueToolInputEndAndCall } from "../../utils/streaming/tool-input-streaming";
import type { ForeignToolCallPart } from "./foreign-recovery";
import {
  findForeignBlockHoldStart,
  findForeignToolCallCloseMatch,
  findForeignToolCallOpenStart,
  lowerAsciiForMarkers,
  recoverGatedForeignCalls,
} from "./foreign-recovery";
import { findEarliestYamlToolTag } from "./tag-finding";

type StreamController =
  TransformStreamDefaultController<LanguageModelV4StreamPart>;

/**
 * Hermes-style `<tool_call>{…}</tool_call>` blocks inside a yaml-xml stream
 * (cross-format salvage). Works on the stream parser's buffer through the
 * given accessors.
 */
export function createYamlStreamForeignBlocks({
  getBuffer,
  setBuffer,
  flushText,
  toolNames,
  tools,
}: {
  getBuffer: () => string;
  setBuffer: (value: string) => void;
  flushText: (controller: StreamController, text?: string) => void;
  toolNames: string[];
  tools: LanguageModelV4FunctionTool[];
}) {
  const emitCalls = (
    controller: StreamController,
    calls: ForeignToolCallPart[]
  ): void => {
    flushText(controller);
    for (const call of calls) {
      controller.enqueue({
        type: "tool-input-start",
        id: call.toolCallId,
        toolName: call.toolName,
      });
      if (call.input.length > 0) {
        controller.enqueue({
          type: "tool-input-delta",
          id: call.toolCallId,
          delta: call.input,
        });
      }
      enqueueToolInputEndAndCall({
        controller,
        id: call.toolCallId,
        toolName: call.toolName,
        input: call.input,
      });
    }
  };

  const flushTextBefore = (controller: StreamController, end: number): void => {
    if (end > 0) {
      flushText(controller, getBuffer().slice(0, end));
    }
  };

  const consumeSensitiveBlock = (
    controller: StreamController,
    block: string,
    start: number,
    end?: number
  ): boolean => {
    if (!toolCallTextHasPrototypeSensitiveKey(block)) {
      return false;
    }
    flushTextBefore(controller, start);
    setBuffer(end === undefined ? "" : getBuffer().slice(end));
    return true;
  };

  /** Recovers or consumes a closed foreign block before any tool tag. */
  const tryConsume = (controller: StreamController): boolean => {
    const buffer = getBuffer();
    const lower = lowerAsciiForMarkers(buffer);
    const start = findForeignToolCallOpenStart(lower);
    if (start === -1) {
      return false;
    }
    const realTag = findEarliestYamlToolTag(buffer, toolNames);
    if (realTag !== null && realTag.index < start) {
      return false;
    }
    const closeMatch = findForeignToolCallCloseMatch(buffer, lower, start);
    if (!closeMatch) {
      return false;
    }
    const end = closeMatch.index + closeMatch.length;
    const block = buffer.slice(start, end);
    const calls = recoverGatedForeignCalls(block, tools);
    if (calls) {
      flushTextBefore(controller, start);
      emitCalls(controller, calls);
      setBuffer(getBuffer().slice(end));
      return true;
    }
    if (findEarliestYamlToolTag(block, toolNames, 1) !== null) {
      return false;
    }
    if (consumeSensitiveBlock(controller, block, start, end)) {
      return true;
    }
    flushText(controller, buffer.slice(0, end));
    setBuffer(getBuffer().slice(end));
    return true;
  };

  /**
   * Where an open foreign JSON block starts before the tool tag at
   * `tagIndex`, or null. A tool tag inside such a block (`"literal
   * <write_file> text"`) waits for the block's close, as generate sees it.
   */
  const openBlockStartBefore = (tagIndex: number): number | null => {
    const buffer = getBuffer();
    const hold = findForeignBlockHoldStart(buffer);
    if (hold === null || hold >= tagIndex) {
      return null;
    }
    const closed =
      findForeignToolCallCloseMatch(
        buffer,
        lowerAsciiForMarkers(buffer),
        hold
      ) !== null;
    return closed ? null : hold;
  };

  /**
   * At finish, a held foreign block that still contains a tool tag: true
   * when it was recovered (or dropped as sensitive), false when its tool
   * tags should be parsed as yaml-xml calls instead.
   */
  const recoverHeldAtFinish = (controller: StreamController): boolean => {
    const buffer = getBuffer();
    const start = findForeignBlockHoldStart(buffer);
    if (
      start === null ||
      (findEarliestYamlToolTag(buffer, toolNames)?.index ?? -1) <= start
    ) {
      return true;
    }
    const block = buffer.slice(start);
    const calls = recoverGatedForeignCalls(block, tools);
    if (calls) {
      flushTextBefore(controller, start);
      emitCalls(controller, calls);
      setBuffer("");
      return true;
    }
    return consumeSensitiveBlock(controller, block, start);
  };

  /** Flushes what is left at finish, recovering a trailing foreign block. */
  const salvageAtFinish = (controller: StreamController): void => {
    const buffer = getBuffer();
    if (!buffer) {
      return;
    }
    const start = findForeignToolCallOpenStart(lowerAsciiForMarkers(buffer));
    if (start === -1) {
      flushText(controller, buffer);
      setBuffer("");
      return;
    }
    const block = buffer.slice(start);
    const calls = recoverGatedForeignCalls(block, tools);
    if (!calls) {
      if (consumeSensitiveBlock(controller, block, start)) {
        return;
      }
      flushText(controller, buffer);
      setBuffer("");
      return;
    }
    flushTextBefore(controller, start);
    emitCalls(controller, calls);
    setBuffer("");
  };

  return {
    openBlockStartBefore,
    recoverHeldAtFinish,
    salvageAtFinish,
    tryConsume,
  };
}
