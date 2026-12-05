import type { ParserOptions } from "../protocol-interface";
import {
  getPotentialTagStartIndex,
  isAsciiWhitespace,
  stripLeadingToolCallCloseTags,
  stripTrailingToolCallCloseTags,
} from "./call-syntax";
import { cdataMaskedLower, findOpenCdataStart } from "./cdata";
import { createQwenStreamTextRecovery } from "./stream-text-recovery";
import type { StreamController } from "./stream-types";

/**
 * Where the stream's prose buffer may be split, so streamed text matches the
 * generate parser. Generate splits the output into text segments at tool
 * calls and strips `</tool_call>` tags (with the whitespace that joins them)
 * at both edges of every segment. The stream mirrors that: it holds back a
 * trailing run of close tags until it knows whether a call, more prose, or
 * the end of output follows.
 */

const CALL_OPENER_PREFIXES_LOWER = [
  "<tool_call",
  "<function",
  "<call",
  "<tool",
  "<invoke",
] as const;

const STANDALONE_PARAM_PREFIXES_LOWER = [
  "<parameter",
  "<param",
  "<argument",
  "<arg",
] as const;

const NON_WHITESPACE_RE = /\S/;
const TOOL_CALL_CLOSE_PREFIX_LOWER = "</tool_call";
const TOOL_CALL_CLOSE_STICKY_RE = /<\/tool_call\s*>/iy;
const REGEX_WHITESPACE_RE = /\s/;
const PARTIAL_TOOL_CALL_CLOSE_WITH_SPACE_RE = /^<\/tool_call\s+$/;

function minIndex(indices: Array<number | null>): number | null {
  let min: number | null = null;
  for (const index of indices) {
    if (index !== null && (min === null || index < min)) {
      min = index;
    }
  }
  return min;
}

/**
 * The earliest call opener (`<tool_call`, `<function`, …) in `lower`, or a
 * trailing prefix of one. `complete` is true once the tag name is followed by
 * a boundary character, so it can no longer turn into other text.
 */
export function findCallOpener(
  lower: string
): { index: number; complete: boolean } | null {
  let best: { index: number; complete: boolean } | null = null;
  for (const prefix of CALL_OPENER_PREFIXES_LOWER) {
    const index = getPotentialTagStartIndex(lower, prefix);
    if (index === null || (best !== null && best.index <= index)) {
      continue;
    }
    best = {
      index,
      complete:
        lower.startsWith(prefix, index) && index + prefix.length < lower.length,
    };
  }
  return best;
}

/** The earliest standalone parameter tag (or trailing prefix of one). */
export function findStandaloneParamIndex(lower: string): number | null {
  return minIndex(
    STANDALONE_PARAM_PREFIXES_LOWER.map((prefix) =>
      getPotentialTagStartIndex(lower, prefix)
    )
  );
}

function skipWhitespaceBackward(text: string, end: number): number {
  let i = end;
  while (i > 0 && isAsciiWhitespace(text[i - 1] ?? "")) {
    i -= 1;
  }
  return i;
}

/**
 * Start of the `</tool_call>` tag (with `\s*` before its `>`) that ends
 * exactly at `end`, or null. Only the tag's own characters are read, so a
 * long run of tags is walked in linear time.
 */
function toolCallCloseStartEndingAt(text: string, end: number): number | null {
  if (text[end - 1] !== ">") {
    return null;
  }
  let nameEnd = end - 1;
  while (nameEnd > 0 && REGEX_WHITESPACE_RE.test(text[nameEnd - 1] ?? "")) {
    nameEnd -= 1;
  }
  const start = nameEnd - TOOL_CALL_CLOSE_PREFIX_LOWER.length;
  if (start < 0) {
    return null;
  }
  TOOL_CALL_CLOSE_STICKY_RE.lastIndex = start;
  const match = TOOL_CALL_CLOSE_STICKY_RE.exec(text);
  return match && start + match[0].length === end ? start : null;
}

/**
 * Start of the run of whitespace and `</tool_call>` tags that ends at `end`
 * (plus, when `end` is the end of the buffer, a trailing partial close tag).
 * Returns `end` when the run holds no tag, so plain whitespace is not held.
 * With `holdWhitespace`, a buffer that is only whitespace is held too: at a
 * segment edge, a close tag may still follow it.
 */
export function findCloseTagRunStart(
  text: string,
  end: number,
  options: { atBufferEnd: boolean; holdWhitespace: boolean }
): number {
  let start = end;
  if (options.atBufferEnd) {
    const lt = text.lastIndexOf("<", end - 1);
    if (lt !== -1) {
      const tail = text.slice(lt, end).toLowerCase();
      if (
        TOOL_CALL_CLOSE_PREFIX_LOWER.startsWith(tail) ||
        PARTIAL_TOOL_CALL_CLOSE_WITH_SPACE_RE.test(tail)
      ) {
        start = lt;
      }
    }
  }
  while (true) {
    const beforeWhitespace = skipWhitespaceBackward(text, start);
    const closeStart = toolCallCloseStartEndingAt(text, beforeWhitespace);
    if (closeStart === null) {
      start = beforeWhitespace;
      break;
    }
    start = closeStart;
  }
  if (options.holdWhitespace && start === 0) {
    return 0;
  }
  return text.slice(start, end).includes("<") ? start : end;
}

type EmitText = (controller: StreamController, text?: string) => void;

/**
 * The stream parser's prose buffer: emits text that can no longer become
 * markup and tracks text-segment edges, where `</tool_call>` is stripped.
 */
export function createQwenStreamTextBuffer({
  emitText,
  isFinalText,
  options,
  state,
}: {
  emitText: EmitText;
  /** True once the output has ended, so the buffer can no longer grow. */
  isFinalText: () => boolean;
  options?: ParserOptions;
  state: { buffer: string };
}) {
  // True at the start of a text segment: the start of output or right after
  // a call. Like generate, `</tool_call>` tags are stripped only at segment
  // edges, so a stray one in the middle of prose stays visible.
  let textAtSegmentStart = true;

  const flushText: EmitText = (controller, text) => {
    if (text && NON_WHITESPACE_RE.test(text)) {
      textAtSegmentStart = false;
    }
    emitText(controller, text);
  };
  const flushTextIfAny = (controller: StreamController, text: string) => {
    if (text.length > 0) {
      flushText(controller, text);
    }
  };

  const { flushRecoveredBufferText, flushRecoveredTrailingText } =
    createQwenStreamTextRecovery({ flushText, options });

  /**
   * Emits the prose at the front of the buffer and keeps what may still be
   * markup: a call opener (or its prefix), a standalone parameter tag, or a
   * trailing run of `</tool_call>` tags. Generate strips those close tags at
   * the edges of a text segment, so the stream holds them until a call,
   * more prose, or the end of output decides.
   *
   * Markup inside a CDATA section is prose, as in generate. An unterminated
   * section (or a partial `<![CDATA[`) is held until its `]]>` arrives: if
   * the output ends first, its opener is plain text and the markup after it
   * is real.
   */
  const flushSafeTextPrefix = (controller: StreamController) => {
    const { buffer } = state;
    const finalText = isFinalText();
    const lower = cdataMaskedLower(buffer, finalText);
    const opener = findCallOpener(lower);
    const paramIndex = findStandaloneParamIndex(lower);
    const openCdataIndex = finalText ? null : findOpenCdataStart(buffer);

    if (paramIndex !== null && (opener === null || paramIndex < opener.index)) {
      flushTextIfAny(controller, buffer.slice(0, paramIndex));
      if (!opener?.complete) {
        // A standalone parameter tag is held so a prototype-sensitive span
        // can be dropped as a whole (see flushRecoveredBufferText).
        state.buffer = buffer.slice(paramIndex);
        return;
      }
      // A stray parameter tag in prose must not hide the call after it:
      // generate parses that call, so emit the prose up to the opener.
      flushRecoveredBufferText(
        controller,
        buffer.slice(paramIndex, opener.index),
        { leading: false, trailing: true }
      );
      state.buffer = buffer.slice(opener.index);
      return;
    }

    if (opener?.complete) {
      flushTextIfAny(
        controller,
        stripTrailingToolCallCloseTags(buffer.slice(0, opener.index))
      );
      state.buffer = buffer.slice(opener.index);
      return;
    }

    const holdEnd = minIndex([opener?.index ?? null, openCdataIndex]);
    const holdFrom = findCloseTagRunStart(buffer, holdEnd ?? buffer.length, {
      atBufferEnd: holdEnd === null,
      holdWhitespace: textAtSegmentStart,
    });
    if (holdFrom > 0) {
      flushRecoveredBufferText(controller, buffer.slice(0, holdFrom), {
        leading: textAtSegmentStart,
        trailing: false,
      });
      state.buffer = buffer.slice(holdFrom);
    }
  };

  const stripLeadingToolCallCloseTagsFromBuffer = () => {
    if (state.buffer && textAtSegmentStart) {
      state.buffer = stripLeadingToolCallCloseTags(state.buffer);
    }
  };

  return {
    flushRecoveredBufferText,
    flushRecoveredTrailingText,
    flushSafeTextPrefix,
    flushText,
    isTextAtSegmentStart: () => textAtSegmentStart,
    markCallEnd: () => {
      textAtSegmentStart = true;
    },
    stripLeadingToolCallCloseTagsFromBuffer,
  };
}
