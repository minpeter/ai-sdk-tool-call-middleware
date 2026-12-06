import type {
  LanguageModelV4FunctionTool,
  LanguageModelV4StreamPart,
} from "@ai-sdk/provider";
import { safeToolCallMetadataText } from "../../utils/primitives/protocol-utils";
import {
  emitFinalizedToolInputLifecycle,
  enqueueToolInputEndAndCall,
} from "../../utils/streaming/tool-input-streaming";
import type { ParserOptions } from "../protocol-interface";
import type {
  Glm5CallSnapshot,
  ResolvedGlm5ProtocolOptions,
} from "./call-parsing";
import { parseGlm5CallBody, stringifyGlm5CallInput } from "./call-parsing";
import { materializeGlm5StreamBody } from "./stream-body";
import type { ActiveGlm5Call } from "./stream-close-scanner";
import { materializeRawGlm5Call } from "./stream-close-scanner";
import { parseUnclosedGlm5CallBody } from "./unclosed-call";

type StreamController =
  TransformStreamDefaultController<LanguageModelV4StreamPart>;

type MarkCallFailed = (
  controller: StreamController,
  call: ActiveGlm5Call,
  raw: string,
  error?: unknown,
  dropReason?: string
) => void;

interface Glm5StreamFinalizationOptions {
  closeToolInput: (controller: StreamController, call: ActiveGlm5Call) => void;
  emitRawFallback: (controller: StreamController, raw: string) => void;
  ensureToolInputStarted: (
    controller: StreamController,
    call: ActiveGlm5Call,
    toolName: string
  ) => void;
  flushText: (controller: StreamController, text?: string) => void;
  markCallFailed: MarkCallFailed;
  options?: ParserOptions;
  protocolOptions: ResolvedGlm5ProtocolOptions;
  tools: LanguageModelV4FunctionTool[];
}

export type FinalizeGlm5Call = (
  controller: StreamController,
  call: ActiveGlm5Call,
  closeTag: string,
  incomplete: boolean
) => void;

export function createGlm5CallFinalizer({
  closeToolInput,
  emitRawFallback,
  flushText,
  ensureToolInputStarted,
  markCallFailed,
  options,
  protocolOptions,
  tools,
}: Glm5StreamFinalizationOptions): FinalizeGlm5Call {
  /** The final parse; `dropReason` explains a call that will not be emitted. */
  const parseFinalSnapshot = (
    call: ActiveGlm5Call,
    incomplete: boolean
  ): { dropReason?: string; snapshot: Glm5CallSnapshot | null } => {
    const body = materializeGlm5StreamBody(call.body);
    if (incomplete) {
      const unclosed = parseUnclosedGlm5CallBody({
        body,
        protocolOptions,
        tools,
      });
      if (unclosed.kind === "truncated") {
        return { dropReason: "unfinished-tool-call", snapshot: null };
      }
      return { snapshot: unclosed.kind === "call" ? unclosed.parsed : null };
    }
    const declared = parseGlm5CallBody({
      body,
      complete: true,
      protocolOptions,
      tools,
    });
    // An undeclared name never started a tool input, so it can only be
    // surfaced here, once the call is explicitly closed.
    if (declared || call.id || !protocolOptions.surfaceUndeclaredToolCalls) {
      return { snapshot: declared };
    }
    return {
      snapshot: parseGlm5CallBody({
        allowUndeclaredTool: true,
        body,
        complete: true,
        protocolOptions,
        tools,
      }),
    };
  };

  const finalizeExecutableCall = (
    controller: StreamController,
    call: ActiveGlm5Call,
    incomplete: boolean,
    raw: string
  ) => {
    if (call.failed) {
      emitRawFallback(controller, raw);
      return;
    }

    let final: ReturnType<typeof parseFinalSnapshot>;
    try {
      final = parseFinalSnapshot(call, incomplete);
    } catch (error) {
      markCallFailed(controller, call, raw, error);
      emitRawFallback(controller, raw);
      return;
    }
    const { snapshot } = final;
    if (!snapshot) {
      markCallFailed(controller, call, raw, undefined, final.dropReason);
      emitRawFallback(controller, raw);
      return;
    }
    ensureToolInputStarted(controller, call, snapshot.toolName);
    if (!(call.id && call.toolName === snapshot.toolName)) {
      markCallFailed(controller, call, raw);
      emitRawFallback(controller, raw);
      return;
    }

    try {
      const finalInput = stringifyGlm5CallInput(snapshot, tools);
      if (!finalInput.startsWith(call.emittedInput)) {
        options?.onError?.(
          "Final JSON does not extend emitted tool-input prefix",
          {
            dropReason: "non-monotonic-glm5-stream-input",
            emittedLength: call.emittedInput.length,
            finalLength: finalInput.length,
            toolCallId: call.id,
            toolName: call.toolName,
          }
        );
        call.failed = true;
        closeToolInput(controller, call);
        emitRawFallback(controller, raw);
        return;
      }
      if (finalInput === call.emittedInput) {
        enqueueToolInputEndAndCall({
          controller,
          id: call.id,
          input: finalInput,
          toolName: snapshot.toolName,
        });
        call.inputEnded = true;
      } else {
        emitFinalizedToolInputLifecycle({
          controller,
          finalInput,
          id: call.id,
          state: call,
          toolName: snapshot.toolName,
        });
        call.inputEnded = true;
      }
      const recoveryCodes = [
        ...snapshot.recoveries,
        ...(incomplete ? ["recovered-missing-tool-call-close"] : []),
      ];
      if (recoveryCodes.length > 0) {
        options?.onError?.("Recovered malformed streaming GLM-5.2 tool call.", {
          recoveryCodes,
          toolCall: safeToolCallMetadataText(raw),
          toolCallId: call.id,
          toolName: snapshot.toolName,
        });
      }
    } catch (error) {
      markCallFailed(controller, call, raw, error);
      emitRawFallback(controller, raw);
    }
  };

  return (controller, call, closeTag, incomplete) => {
    if (call.oversized) {
      return;
    }
    const raw = materializeRawGlm5Call(call, closeTag);
    if (call.markdownCodePrefixed) {
      flushText(controller, raw);
      return;
    }
    finalizeExecutableCall(controller, call, incomplete, raw);
  };
}
