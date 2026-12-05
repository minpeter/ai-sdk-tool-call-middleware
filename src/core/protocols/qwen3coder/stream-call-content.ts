import type { LanguageModelV4StreamPart } from "@ai-sdk/provider";

import { cdataMaskedLower } from "./cdata";

export interface QwenStreamCallState {
  args: Record<string, unknown>;
  buffer: string;
  emittedInput: string;
  endTagName: string;
  hasEmittedStart: boolean;
  partialParam: { name: string; value: string } | null;
  pendingToolInputParts: LanguageModelV4StreamPart[];
  /**
   * Where the call sits, for the boundaries generate splits it at: a
   * top-level call also ends at a `<tool_call>` opener, and a call inside a
   * `<tool_call>` also ends at the container's `</tool_call>`.
   */
  placement?: "top-level" | "in-container";
  raw: string;
  toolCallId: string;
  toolName: string | null;
  /** Set at finish when the output ends inside one of the call's parameters. */
  truncated?: boolean;
}

type QwenParamTagParseResult =
  | {
      kind: "match";
      start: number;
      end: number;
      name: string;
      value: string;
      truncated?: true;
    }
  | {
      kind: "partial";
      start: number;
      openEnd: number | null;
      name?: string;
      value?: string;
      truncated?: true;
    }
  | {
      kind: "skip";
      start: number;
      end: number;
    };

function consumeToolNameTag(options: {
  callState: QwenStreamCallState;
  work: string;
  nameTagRe: RegExp;
  normalizeXmlTextValue: (value: string) => string;
  maybeEmitToolInputStart: () => void;
}): string {
  if (options.callState.toolName) {
    return options.work;
  }

  const match = options.nameTagRe.exec(options.work);
  if (!match) {
    return options.work;
  }

  const value = options.normalizeXmlTextValue(match[2] ?? "");
  if (value.trim().length > 0) {
    options.callState.toolName = value;
  }

  const start = match.index ?? 0;
  const consumedLength = match[0]?.length ?? 0;
  const nextWork =
    options.work.slice(0, start) + options.work.slice(start + consumedLength);

  options.maybeEmitToolInputStart();
  return nextWork;
}

function consumeSingleParamTag(options: {
  allowEndOfString: boolean;
  atEnd: boolean;
  callState: QwenStreamCallState;
  lastKept: number;
  lower: string;
  lt: number;
  work: string;
  parseParamTagAt: (
    text: string,
    lowerText: string,
    startIndex: number,
    options?: {
      allowEndOfString?: boolean;
      callEndTagNameLower?: string | null;
    }
  ) => QwenParamTagParseResult | null;
  mergeParamValue: (
    args: Record<string, unknown>,
    name: string,
    value: string
  ) => void;
}): {
  nextIndex: number;
  nextLastKept: number;
  shouldStop: boolean;
} {
  const parsed = options.parseParamTagAt(
    options.work,
    options.lower,
    options.lt,
    {
      allowEndOfString: options.allowEndOfString,
      // A `<tool_call>` holding parameters directly ends values at
      // `</function>` and `</tool_call>`, like generate's parse of it.
      callEndTagNameLower:
        options.callState.endTagName === "tool_call"
          ? null
          : options.callState.endTagName,
    }
  );

  if (!parsed) {
    return {
      nextIndex: options.lt + 1,
      nextLastKept: options.lastKept,
      shouldStop: false,
    };
  }
  // Only the finish-time parse ends where the output ends; content before a
  // close tag or the next call is bounded by that markup instead.
  if (options.atEnd && parsed.kind !== "skip" && parsed.truncated) {
    options.callState.truncated = true;
  }

  if (parsed.kind === "partial") {
    options.callState.partialParam =
      parsed.name !== undefined && parsed.value !== undefined
        ? { name: parsed.name, value: parsed.value }
        : null;
    return {
      nextIndex: options.lt + 1,
      nextLastKept: options.lastKept,
      shouldStop: true,
    };
  }

  if (parsed.kind === "skip") {
    options.callState.partialParam = null;
    return {
      nextIndex: parsed.end,
      nextLastKept: parsed.end,
      shouldStop: false,
    };
  }

  options.callState.partialParam = null;
  options.mergeParamValue(options.callState.args, parsed.name, parsed.value);
  return {
    nextIndex: parsed.end,
    nextLastKept: parsed.end,
    shouldStop: false,
  };
}

function consumeParamTags(options: {
  callState: QwenStreamCallState;
  work: string;
  allowEndOfString: boolean;
  atEnd: boolean;
  parseParamTagAt: (
    text: string,
    lowerText: string,
    startIndex: number,
    options?: {
      allowEndOfString?: boolean;
      callEndTagNameLower?: string | null;
    }
  ) => QwenParamTagParseResult | null;
  mergeParamValue: (
    args: Record<string, unknown>,
    name: string,
    value: string
  ) => void;
  maybeEmitToolInputStart: () => void;
}): string {
  // A value is final at a close boundary or at finish (allowEndOfString);
  // until then an unterminated CDATA section hides the rest of the work.
  const lower = cdataMaskedLower(options.work, options.allowEndOfString);
  let index = 0;
  let lastKept = 0;

  while (true) {
    const lt = lower.indexOf("<", index);
    if (lt === -1) {
      break;
    }

    const step = consumeSingleParamTag({
      allowEndOfString: options.allowEndOfString,
      atEnd: options.atEnd,
      callState: options.callState,
      lower,
      lt,
      work: options.work,
      lastKept,
      parseParamTagAt: options.parseParamTagAt,
      mergeParamValue: options.mergeParamValue,
    });

    index = step.nextIndex;
    lastKept = step.nextLastKept;
    if (step.shouldStop) {
      break;
    }
  }

  options.maybeEmitToolInputStart();
  // Text before a consumed parameter is inside the call (generate's call
  // block swallows it too), so only the tail after the last one is kept.
  return lastKept > 0 ? options.work.slice(lastKept) : options.work;
}

export function parseCallContent(options: {
  callState: QwenStreamCallState;
  content: string;
  allowEndOfString: boolean;
  /** The content ends where the model output ends (finish). */
  atEnd?: boolean;
  nameTagRe: RegExp;
  normalizeXmlTextValue: (value: string) => string;
  parseParamTagAt: (
    text: string,
    lowerText: string,
    startIndex: number,
    options?: {
      allowEndOfString?: boolean;
      callEndTagNameLower?: string | null;
    }
  ) => QwenParamTagParseResult | null;
  mergeParamValue: (
    args: Record<string, unknown>,
    name: string,
    value: string
  ) => void;
  maybeEmitToolInputStart: () => void;
  maybeEmitToolInputProgress: () => void;
}): string {
  let work = options.content;
  work = consumeToolNameTag({
    callState: options.callState,
    work,
    nameTagRe: options.nameTagRe,
    normalizeXmlTextValue: options.normalizeXmlTextValue,
    maybeEmitToolInputStart: options.maybeEmitToolInputStart,
  });

  work = consumeParamTags({
    callState: options.callState,
    work,
    allowEndOfString: options.allowEndOfString,
    atEnd: options.atEnd === true,
    parseParamTagAt: options.parseParamTagAt,
    mergeParamValue: options.mergeParamValue,
    maybeEmitToolInputStart: options.maybeEmitToolInputStart,
  });

  options.maybeEmitToolInputStart();
  options.maybeEmitToolInputProgress();
  return work;
}
