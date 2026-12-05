import { generateToolCallId } from "../../utils/primitives/id";
import { safeToolCallMetadataText } from "../../utils/primitives/protocol-utils";
import { toolCallTextHasPrototypeSensitiveKey } from "../../utils/security/prototype-sensitive-keys";
import type { ParserOptions } from "../protocol-interface";
import {
  stripLeadingToolCallCloseTags,
  stripTrailingToolCallCloseTags,
} from "./call-syntax";
import { emitTextWithSensitiveStandaloneParamDrops } from "./sensitive-standalone-param";
import type { StreamController, StreamingCallState } from "./stream-types";

type FlushText = (controller: StreamController, text?: string) => void;

export function createQwenStreamTextRecovery({
  flushText,
  options,
}: {
  flushText: FlushText;
  options?: ParserOptions;
}) {
  const flushRecoveredTrailingText = (
    controller: StreamController,
    callState: StreamingCallState,
    trailingText: string
  ) => {
    if (trailingText.length === 0) {
      return;
    }
    if (toolCallTextHasPrototypeSensitiveKey(trailingText)) {
      const raw = `${callState.raw}${trailingText}`;
      options?.onError?.("Dropped sensitive qwen3CoderProtocol text.", {
        toolCallId: callState.toolCallId,
        toolCall: safeToolCallMetadataText(raw),
        ...(callState.toolName ? { toolName: callState.toolName } : {}),
        dropReason: "sensitive-tool-call-trailing-text",
      });
      return;
    }
    flushText(controller, trailingText);
  };

  /**
   * Emits buffered prose, dropping prototype-sensitive spans. `</tool_call>`
   * tags are stripped at the edges the generate parser strips them: the
   * start of a text segment (output start or right after a call) and its
   * end (output end or right before a call).
   */
  const flushRecoveredBufferText = (
    controller: StreamController,
    value: string,
    edges: { leading: boolean; trailing: boolean } = {
      leading: true,
      trailing: true,
    }
  ) => {
    const withoutLeading = edges.leading
      ? stripLeadingToolCallCloseTags(value)
      : value;
    const text = edges.trailing
      ? stripTrailingToolCallCloseTags(withoutLeading)
      : withoutLeading;
    if (text.length === 0) {
      return;
    }
    if (toolCallTextHasPrototypeSensitiveKey(text)) {
      const droppedBoundedSpan = emitTextWithSensitiveStandaloneParamDrops({
        text,
        emitText: (segment) => {
          flushText(controller, segment);
        },
        onSensitiveText: (sensitiveText) => {
          options?.onError?.("Dropped sensitive qwen3CoderProtocol text.", {
            toolCallId: generateToolCallId(),
            toolCall: safeToolCallMetadataText(sensitiveText),
            dropReason: "sensitive-tool-call-trailing-text",
          });
        },
      });
      if (droppedBoundedSpan) {
        return;
      }
      options?.onError?.("Dropped sensitive qwen3CoderProtocol text.", {
        toolCallId: generateToolCallId(),
        toolCall: safeToolCallMetadataText(text),
        dropReason: "sensitive-tool-call-trailing-text",
      });
      return;
    }
    flushText(controller, text);
  };

  return { flushRecoveredBufferText, flushRecoveredTrailingText };
}
