import type { LanguageModelV4StreamPart } from "@ai-sdk/provider";
import { appendGlm5ScannedStreamBody } from "./stream-close-scanner";
import type { Glm5StreamLifecycle } from "./stream-lifecycle";
import type { ActiveGlm5Call } from "./stream-state";
import { isPotentialGlm5ToolCallClosePrefix } from "./tag-scanning";

type StreamController =
  TransformStreamDefaultController<LanguageModelV4StreamPart>;

const TOOL_CALL_CLOSE_AT_START_RE = /^<\s*\/\s*tool_call\s*>/i;

export function resolveGlm5BodyLimitBoundary({
  bodyLengthLimit,
  call,
  controller,
  lifecycle,
  textBuffer,
}: {
  bodyLengthLimit: number;
  call: ActiveGlm5Call;
  controller: StreamController;
  lifecycle: Glm5StreamLifecycle;
  textBuffer: string;
}): { stop: boolean; textBuffer: string } {
  if (
    call.body.length !== bodyLengthLimit ||
    textBuffer.length === 0 ||
    call.markdownCodePrefixed
  ) {
    return { stop: false, textBuffer };
  }

  const close = TOOL_CALL_CLOSE_AT_START_RE.exec(textBuffer)?.[0];
  if (close) {
    appendGlm5ScannedStreamBody(call, close);
    return { stop: false, textBuffer: textBuffer.slice(close.length) };
  }
  if (isPotentialGlm5ToolCallClosePrefix(textBuffer)) {
    lifecycle.updateToolInputProgress(controller, call);
  } else {
    lifecycle.markCallOversized(controller, call);
  }
  return { stop: true, textBuffer };
}
