import type { LanguageModelV4FunctionTool } from "@ai-sdk/provider";
import { parseGlm5CallBody } from "./call-parser";
import type {
  Glm5CallSnapshot,
  ResolvedGlm5ProtocolOptions,
} from "./call-types";

const TOOL_CALL_CLOSE = "</tool_call>";
const MISSING_VALUE_CLOSE = "recovered-missing-arg-value-close";

export type UnclosedGlm5Call =
  | { kind: "call"; parsed: Glm5CallSnapshot }
  /** The output ended inside an argument value: the value may be cut. */
  | { kind: "truncated" }
  | { kind: "invalid" };

/** Removes a `</tool_call>` cut off at the very end of the output. */
function stripCutToolCallClose(body: string): string {
  const lower = body.toLowerCase();
  const max = Math.min(lower.length, TOOL_CALL_CLOSE.length - 1);
  for (let length = max; length > 0; length -= 1) {
    if (lower.endsWith(TOOL_CALL_CLOSE.slice(0, length))) {
      return body.slice(0, -length);
    }
  }
  return body;
}

/**
 * The final parse of a call whose `</tool_call>` never came, shared by the
 * generate and stream parsers. A call is kept only when its arguments are
 * complete (every `<arg_value>` has its `</arg_value>`) and just the outer
 * close is missing; a call cut inside a value is reported as truncated.
 */
export function parseUnclosedGlm5CallBody(options: {
  body: string;
  protocolOptions: ResolvedGlm5ProtocolOptions;
  tools: LanguageModelV4FunctionTool[];
}): UnclosedGlm5Call {
  const parsed = parseGlm5CallBody({
    body: stripCutToolCallClose(options.body),
    closedBody: false,
    complete: true,
    protocolOptions: options.protocolOptions,
    tools: options.tools,
  });
  if (!parsed) {
    return { kind: "invalid" };
  }
  if (parsed.recoveries.includes(MISSING_VALUE_CLOSE)) {
    return { kind: "truncated" };
  }
  return { kind: "call", parsed };
}
