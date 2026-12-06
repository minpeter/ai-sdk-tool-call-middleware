import { escapeRegExp } from "../../../shared/regex";
import {
  QWEN3CODER_TOOL_PARSER_STREAM_CALL_OPEN_TAG_RE,
  QWEN3CODER_TOOL_PARSER_STREAM_TOOL_CALL_CLOSE_TAG_RE,
  stripLeadingCallCloseTags,
  TOOL_CALL_OPEN_RE,
} from "./call-syntax";
import { maskCdataSections } from "./cdata";
import { maskParamBodies } from "./param-masking";

import type { StreamController, StreamingCallState } from "./stream-types";

interface CallConsumptionOptions {
  failTruncatedCall: (
    controller: StreamController,
    callState: StreamingCallState,
    rawToolCallText: string
  ) => void;
  finalizeCall: (
    controller: StreamController,
    callState: StreamingCallState,
    fallbackToolName: string | null,
    rawToolCallText?: string | null
  ) => boolean;
  onFinalized: () => void;
  parseStreamingCallContent: (
    controller: StreamController,
    callState: StreamingCallState,
    content: string,
    allowEndOfString: boolean,
    atEnd?: boolean
  ) => string;
}

export function createQwenStreamCallConsumption({
  failTruncatedCall,
  finalizeCall,
  onFinalized,
  parseStreamingCallContent,
}: CallConsumptionOptions) {
  // This cache is scoped to createStreamParser (per-stream), so it cannot outlive
  // one stream invocation.
  // It is bounded by the small set of endTagName values {call, function, tool,
  // invoke, tool_call}, so this is effectively ~5 entries max.
  // Eviction is unnecessary because the keyspace is fixed and tiny.
  const closeTagCache = new Map<string, RegExp>();

  // While a large parameter value streams in, every chunk used to rescan the
  // whole accumulated call buffer (close-tag regex, next-call regex, and a
  // full re-parse including toLowerCase), which is O(total) per chunk and
  // quadratic overall. Scans are amortized instead: once the buffer exceeds
  // SCAN_DEFER_MIN_BUFFER_LENGTH, a full scan only runs after the buffer has
  // grown by ~1/8, capped at SCAN_DEFER_MAX_INTERVAL so tool-input progress
  // keeps a steady ~1KB cadence for the UI. Total scan work stays bounded
  // (O(n^2 / 1024), negligible for realistic sizes). Final results are
  // unchanged — a cheap carry check forces an immediate scan when close-tag
  // text arrives, and deferral is disabled (plus a catch-up scan runs)
  // before finish reconciliation. Below the threshold, behavior is
  // byte-identical, including tool-input progress timing.
  const SCAN_DEFER_MIN_BUFFER_LENGTH = 4096;
  const SCAN_DEFER_MAX_INTERVAL = 1024;
  const scanThresholds = new WeakMap<StreamingCallState, number>();
  const scanCarries = new WeakMap<StreamingCallState, string>();
  const noBoundaryBuffers = new WeakMap<StreamingCallState, string>();
  let scanDeferralEnabled = true;
  // While the stream can still grow, an unterminated CDATA section hides the
  // rest of the buffer (its terminator may still arrive). At finish the text
  // is final, so an unterminated opener is plain text, as in generate.
  let finalText = false;

  const disableScanDeferral = () => {
    scanDeferralEnabled = false;
    finalText = true;
  };

  const shouldDeferScan = (
    callState: StreamingCallState,
    incoming: string
  ): boolean => {
    if (!scanDeferralEnabled) {
      return false;
    }
    const { length } = callState.buffer;
    if (length <= SCAN_DEFER_MIN_BUFFER_LENGTH) {
      return false;
    }
    const threshold = scanThresholds.get(callState);
    if (threshold === undefined || length >= threshold) {
      return false;
    }
    // Cheap close-tag trigger: when close-tag text arrives in the appended
    // region (plus a small carry for tags split across chunks), force an
    // immediate full scan so call completion is observed in the same chunk
    // as the undeferred path. Flexible-whitespace variants (`< / tool >`)
    // are not matched here; the capped threshold bounds their delay to
    // ~1KB, and the finish catch-up covers stream end.
    const closeHint = `</${callState.endTagName}`;
    const carry = scanCarries.get(callState) ?? "";
    const region = (carry + incoming).toLowerCase();
    if (region.includes(closeHint)) {
      return false;
    }
    scanCarries.set(
      callState,
      (carry + incoming).slice(-(closeHint.length - 1))
    );
    return true;
  };

  const scheduleNextScan = (callState: StreamingCallState) => {
    const { length } = callState.buffer;
    scanThresholds.set(
      callState,
      length +
        Math.max(512, Math.min(SCAN_DEFER_MAX_INTERVAL, Math.floor(length / 8)))
    );
    // Re-seed the carry from the already-scanned (and therefore flat) buffer
    // tail so a close tag completing right after a scan is still caught.
    const closeHintLength = 2 + callState.endTagName.length;
    scanCarries.set(callState, callState.buffer.slice(-(closeHintLength - 1)));
  };

  const getCloseTagPattern = (endTagName: string): RegExp => {
    const cached = closeTagCache.get(endTagName);
    if (cached) {
      return cached;
    }

    const created = new RegExp(
      `<\\s*\\/\\s*${escapeRegExp(endTagName)}\\s*>`,
      "i"
    );
    closeTagCache.set(endTagName, created);
    return created;
  };

  /**
   * Where the call ends without its own close tag, as generate splits it:
   * at the next call opener; for a top-level call also at a `<tool_call>`
   * opener, and for a call inside a container at the container's
   * `</tool_call>` (left in the remainder for the container to close).
   */
  const getNextCallStartInBuffer = (
    callState: StreamingCallState,
    maskedBuffer: string
  ): number => {
    if (callState.endTagName === "tool_call") {
      return -1;
    }
    const indices = [
      QWEN3CODER_TOOL_PARSER_STREAM_CALL_OPEN_TAG_RE.exec(maskedBuffer)?.index,
      callState.placement === "top-level"
        ? TOOL_CALL_OPEN_RE.exec(maskedBuffer)?.index
        : undefined,
      callState.placement === "in-container"
        ? QWEN3CODER_TOOL_PARSER_STREAM_TOOL_CALL_CLOSE_TAG_RE.exec(
            maskedBuffer
          )?.index
        : undefined,
    ].filter((index): index is number => index !== undefined);
    return indices.length > 0 ? Math.min(...indices) : -1;
  };

  const finalizeStreamingCall = (
    controller: StreamController,
    callState: StreamingCallState,
    fallbackToolName: string | null,
    remainder: string
  ) => {
    const rawToolCallText =
      remainder.length > 0 && callState.raw.endsWith(remainder)
        ? callState.raw.slice(0, -remainder.length)
        : callState.raw;
    const ok = finalizeCall(
      controller,
      callState,
      fallbackToolName,
      rawToolCallText
    );
    if (ok) {
      onFinalized();
    }
  };

  const consumeCallAtNextBoundary = (
    controller: StreamController,
    callState: StreamingCallState,
    fallbackToolName: string | null,
    nextCallStart: number
  ): { done: true; remainder: string } => {
    const beforeNextCall = callState.buffer.slice(0, nextCallStart);
    const afterNextCall = callState.buffer.slice(nextCallStart);
    // An unclosed nameless opener terminated by a following `<function=...>`
    // opener (rather than `</tool_call>`) is a gap block and must not inherit
    // the outer `<tool_call name="...">` fallback name.
    const nextMatch =
      QWEN3CODER_TOOL_PARSER_STREAM_CALL_OPEN_TAG_RE.exec(afterNextCall);
    const closedByNextCallOpener = nextMatch !== null && nextMatch.index === 0;

    callState.buffer = parseStreamingCallContent(
      controller,
      callState,
      beforeNextCall,
      true
    );
    finalizeStreamingCall(
      controller,
      callState,
      closedByNextCallOpener ? null : fallbackToolName,
      afterNextCall
    );
    return { done: true, remainder: afterNextCall };
  };

  const findUnmaskedCallBoundary = (
    callState: StreamingCallState
  ): { closeMatch: RegExpExecArray | null; nextCallStart: number } => {
    const closeTagPattern = getCloseTagPattern(callState.endTagName);
    const hasRawClose = closeTagPattern.test(callState.buffer);
    const rawNextCallStart = getNextCallStartInBuffer(
      callState,
      callState.buffer
    );
    if (!hasRawClose && rawNextCallStart === -1) {
      return { closeMatch: null, nextCallStart: -1 };
    }
    const maskedBuffer = maskParamBodies(
      maskCdataSections(callState.buffer, finalText),
      finalText
    );
    return {
      closeMatch: closeTagPattern.exec(maskedBuffer),
      nextCallStart: getNextCallStartInBuffer(callState, maskedBuffer),
    };
  };

  const consumeCall = (
    controller: StreamController,
    callState: StreamingCallState,
    incoming: string,
    fallbackToolName: string | null
  ): { done: boolean; remainder: string } => {
    const prevBuffer = callState.buffer;
    callState.buffer += incoming;
    callState.raw += incoming;

    if (shouldDeferScan(callState, incoming)) {
      return { done: false, remainder: "" };
    }

    // All four close/next-call boundary regexes end with `>`, so when the
    // previous scan found no unmasked boundary and `incoming` adds no `>`,
    // re-running CDATA/param masking and boundary regexes cannot find one.
    const skipBoundaryScan =
      !(finalText || incoming.includes(">")) &&
      noBoundaryBuffers.get(callState) === prevBuffer;

    const { closeMatch, nextCallStart } = skipBoundaryScan
      ? { closeMatch: null, nextCallStart: -1 }
      : findUnmaskedCallBoundary(callState);
    const closeStart = closeMatch?.index ?? -1;
    const shouldCloseAtNextBoundary =
      nextCallStart !== -1 && (closeStart === -1 || nextCallStart < closeStart);

    if (shouldCloseAtNextBoundary) {
      noBoundaryBuffers.delete(callState);
      return consumeCallAtNextBoundary(
        controller,
        callState,
        fallbackToolName,
        nextCallStart
      );
    }

    if (!closeMatch) {
      const preParseBuffer = callState.buffer;
      callState.buffer = parseStreamingCallContent(
        controller,
        callState,
        callState.buffer,
        false
      );
      if (callState.buffer === preParseBuffer) {
        noBoundaryBuffers.set(callState, callState.buffer);
      } else {
        noBoundaryBuffers.delete(callState);
      }
      scheduleNextScan(callState);
      return { done: false, remainder: "" };
    }

    noBoundaryBuffers.delete(callState);
    const closeEnd = closeStart + (closeMatch[0]?.length ?? 0);
    const beforeClose = callState.buffer.slice(0, closeStart);
    const afterClose = callState.buffer.slice(closeEnd);

    parseStreamingCallContent(controller, callState, beforeClose, true);
    callState.buffer = "";
    finalizeStreamingCall(controller, callState, fallbackToolName, afterClose);
    return { done: true, remainder: afterClose };
  };

  /**
   * Finalizes a call the output ended inside of. A call cut off inside a
   * parameter is dropped (`truncated`, already reported with `rawText`); a
   * call whose parameters are all closed is emitted.
   */
  const finalizeCallAtFinish = (
    controller: StreamController,
    callState: StreamingCallState,
    fallbackToolName: string | null,
    rawText: string = callState.raw
  ): {
    ok: boolean;
    rawTrailingText: string;
    trailingText: string;
    truncated?: true;
  } => {
    callState.buffer = parseStreamingCallContent(
      controller,
      callState,
      callState.buffer,
      true,
      true
    );
    if (callState.truncated) {
      callState.buffer = "";
      failTruncatedCall(controller, callState, rawText);
      return {
        ok: false,
        rawTrailingText: "",
        trailingText: "",
        truncated: true,
      };
    }
    const rawTrailingText = callState.buffer;
    callState.buffer = "";
    const ok = finalizeCall(controller, callState, fallbackToolName, null);
    return {
      ok,
      rawTrailingText,
      trailingText: stripLeadingCallCloseTags(rawTrailingText),
    };
  };

  return { consumeCall, disableScanDeferral, finalizeCallAtFinish };
}
