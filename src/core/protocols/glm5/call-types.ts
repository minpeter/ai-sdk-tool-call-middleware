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
