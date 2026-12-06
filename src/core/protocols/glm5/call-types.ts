export type Glm5StringBoundaryNormalization = "layout" | "preserve";

export interface Glm5ProtocolOptions {
  /** Recover a final call whose closing structural tag was truncated. */
  recoverIncompleteToolCalls?: boolean;
  /** Recover uniquely matching case/punctuation variants of declared names. */
  recoverNames?: boolean;
  /**
   * Preserve a bounded bare code reference for an explicitly open object
   * schema. This matches GLM's raw-string argument grammar for handles such as
   * `responseData` without evaluating or completing arbitrary expressions.
   */
  recoverOpaqueObjectReferences?: boolean;
  /**
   * `preserve` (default) keeps string values exactly as the model wrote them,
   * as the GLM chat template writes them (`<arg_value>{{ v }}</arg_value>`).
   * `layout` also removes a leading line break plus indentation and a
   * trailing line break plus indentation, for models that lay values out on
   * their own lines.
   *
   * In either mode, a string value the model XML-escaped as a whole (an
   * entity and no bare `<` or `&`, as in `i &lt;= 10`) is then decoded;
   * values parsed as JSON never are.
   */
  stringBoundaryNormalization?: Glm5StringBoundaryNormalization;
  /**
   * Emit a closed, well-formed call whose name matches no declared tool as a
   * tool call (with schema-less arguments) instead of dropping it. The AI SDK
   * then reports it as NoSuchToolError so the model can recover, which matters
   * with `toolSearch()`/`deferLoading` where tools come and go between steps.
   * Applies to the tagged `<arg_key>`/`<arg_value>` form only; prototype-
   * sensitive names and calls containing another `<tool_call>` still fail
   * closed. Off by default: unknown tool names fail closed.
   */
  surfaceUndeclaredToolCalls?: boolean;
}

export interface ResolvedGlm5ProtocolOptions {
  recoverIncompleteToolCalls: boolean;
  recoverNames: boolean;
  recoverOpaqueObjectReferences: boolean;
  stringBoundaryNormalization: Glm5StringBoundaryNormalization;
  surfaceUndeclaredToolCalls: boolean;
}

export interface ParsedGlm5Call {
  args: Record<string, unknown>;
  rawToolName: string;
  recoveries: string[];
  toolName: string;
}

export interface Glm5CallSnapshot extends ParsedGlm5Call {
  hasPartialValue: boolean;
}

export interface NameResolution {
  recovered: boolean;
  value: string;
}

export const MAX_GLM5_CALL_BODY_LENGTH = 1_048_576;

export function resolveGlm5ProtocolOptions(
  options?: Glm5ProtocolOptions
): ResolvedGlm5ProtocolOptions {
  return {
    recoverOpaqueObjectReferences:
      options?.recoverOpaqueObjectReferences !== false,
    recoverIncompleteToolCalls: options?.recoverIncompleteToolCalls !== false,
    recoverNames: options?.recoverNames !== false,
    stringBoundaryNormalization:
      options?.stringBoundaryNormalization ?? "preserve",
    surfaceUndeclaredToolCalls: options?.surfaceUndeclaredToolCalls === true,
  };
}

export const VALUE_CLOSED_BY_ARG_KEY_RECOVERY =
  "recovered-arg-value-closed-by-arg-key-close";
export const MISSING_VALUE_CLOSE_RECOVERY = "recovered-missing-arg-value-close";
export const IMPLICIT_VALUE_CLOSE_RECOVERY =
  "recovered-implicit-arg-value-close";
const UNCLOSED_TAG_RECOVERIES: ReadonlySet<string> = new Set([
  "recovered-missing-arg-key-close",
  MISSING_VALUE_CLOSE_RECOVERY,
  IMPLICIT_VALUE_CLOSE_RECOVERY,
]);

/**
 * How far to trust a `</tool_call>` candidate whose body parsed as `call`.
 * - `final`: the body is well formed, so this candidate closes the call.
 * - `unclosed-tag`: a tag was left open, so the `</tool_call>` may be value
 *   text; a later candidate that parses cleanly wins.
 * - `arg-key-close`: the last value ended at a `</arg_key>` right before this
 *   candidate (or an intermediate value was implicitly closed before a later
 *   declared `<arg_key>` while the final value ended cleanly at `</arg_value>`).
 *   The next tool-call tag decides: another `</tool_call>` means the value goes
 *   on, so the later candidate is tried; a `<tool_call>` (the next parallel
 *   call), or no tag at all, means this one closes it.
 */
export function classifyGlm5CloseCandidate(
  call: ParsedGlm5Call,
  bodyEndsWithArgKeyClose: boolean,
  bodyEndsWithArgValueClose = false
): "arg-key-close" | "final" | "unclosed-tag" {
  if (call.recoveries.some((code) => UNCLOSED_TAG_RECOVERIES.has(code))) {
    return bodyEndsWithArgValueClose &&
      call.recoveries.includes(IMPLICIT_VALUE_CLOSE_RECOVERY) &&
      !call.recoveries.includes(MISSING_VALUE_CLOSE_RECOVERY)
      ? "arg-key-close"
      : "unclosed-tag";
  }
  return bodyEndsWithArgKeyClose &&
    call.recoveries.includes(VALUE_CLOSED_BY_ARG_KEY_RECOVERY)
    ? "arg-key-close"
    : "final";
}
