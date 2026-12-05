import type { Glm5StreamBody } from "./stream-body";

export interface Glm5TagMatch {
  end: number;
  raw: string;
  start: number;
}

export interface Glm5CloseTagScanner {
  /**
   * The last `</tool_call>` candidate, when its last value ended at a
   * `</arg_key>`. It closes the call unless another `</tool_call>` comes
   * before the next `<tool_call>`.
   */
  argKeyClose: Glm5TagMatch | null;
  argValueDepth: number;
  candidateParts: string[] | null;
  candidateStart: number;
  closeCandidateCount: number;
  cursor: number;
  firstClose: Glm5TagMatch | null;
  nestedToolCallDepth: number;
  nestedToolCallOutsideArgValue: boolean;
  nestedToolCallSeen: boolean;
  pendingChunks: string[];
  pendingClose: Glm5TagMatch | null;
}

export interface ActiveGlm5Call {
  body: Glm5StreamBody;
  closeScanner: Glm5CloseTagScanner;
  closeSelectionRejected: boolean;
  emittedInput: string;
  failed: boolean;
  id: string | null;
  inputEnded: boolean;
  markdownCodePrefixed: boolean;
  nextProgressParseLength: number;
  openTag: string;
  oversized: boolean;
  suppressRemainderResync: boolean;
  toolName: string | null;
}

export function createActiveGlm5Call({
  body,
  closeScanner,
  markdownCodePrefixed,
  openTag,
}: {
  body: Glm5StreamBody;
  closeScanner: Glm5CloseTagScanner;
  markdownCodePrefixed: boolean;
  openTag: string;
}): ActiveGlm5Call {
  return {
    body,
    closeSelectionRejected: false,
    closeScanner,
    emittedInput: "",
    failed: false,
    id: null,
    inputEnded: false,
    markdownCodePrefixed,
    nextProgressParseLength: 0,
    openTag,
    oversized: false,
    suppressRemainderResync: false,
    toolName: null,
  };
}

export function prependGlm5StreamRemainder(
  call: ActiveGlm5Call,
  remainder: string,
  textBuffer: string
): string {
  return call.suppressRemainderResync
    ? textBuffer
    : `${remainder}${textBuffer}`;
}
