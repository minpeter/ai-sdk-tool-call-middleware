import type { LanguageModelV4FunctionTool } from "@ai-sdk/provider";
import { parseGlm5CallBody as parseCallBody } from "./call-parser";
import { stringifyGlm5CallInput as stringifyCallInput } from "./call-serialization";
import type {
  Glm5CallSnapshot as CallSnapshot,
  ParsedGlm5Call as ParsedCall,
  Glm5ProtocolOptions as ProtocolOptions,
  ResolvedGlm5ProtocolOptions as ResolvedProtocolOptions,
  Glm5StringBoundaryNormalization as StringBoundaryNormalization,
} from "./call-types";
import {
  MAX_GLM5_CALL_BODY_LENGTH as CALL_BODY_LENGTH_LIMIT,
  resolveGlm5ProtocolOptions as resolveProtocolOptions,
} from "./call-types";
import { hasExplicitlyClosedGlm5TaggedBody as hasExplicitlyClosedTaggedBody } from "./tag-scanning";

export type Glm5StringBoundaryNormalization = StringBoundaryNormalization;
export type Glm5ProtocolOptions = ProtocolOptions;
export type ResolvedGlm5ProtocolOptions = ResolvedProtocolOptions;
export type ParsedGlm5Call = ParsedCall;
export type Glm5CallSnapshot = CallSnapshot;

export const MAX_GLM5_CALL_BODY_LENGTH = CALL_BODY_LENGTH_LIMIT;

export function resolveGlm5ProtocolOptions(
  options?: Glm5ProtocolOptions
): ResolvedGlm5ProtocolOptions {
  return resolveProtocolOptions(options);
}

export function hasExplicitlyClosedGlm5TaggedBody(body: string): boolean {
  return hasExplicitlyClosedTaggedBody(body);
}

export function parseGlm5CallBody(options: {
  allowUndeclaredTool?: boolean;
  body: string;
  closedBody?: boolean;
  complete: boolean;
  protocolOptions: ResolvedGlm5ProtocolOptions;
  tools: LanguageModelV4FunctionTool[];
}): Glm5CallSnapshot | null {
  return parseCallBody(options);
}

export function stringifyGlm5CallInput(
  call: Pick<ParsedGlm5Call, "args" | "toolName">,
  tools: LanguageModelV4FunctionTool[]
): string {
  return stringifyCallInput(call, tools);
}
