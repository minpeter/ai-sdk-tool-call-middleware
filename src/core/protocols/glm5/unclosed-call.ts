import type { LanguageModelV4FunctionTool } from "@ai-sdk/provider";
import { parseGlm5CallBody } from "./call-parser";
import type {
  Glm5CallSnapshot,
  ResolvedGlm5ProtocolOptions,
} from "./call-types";
import { MISSING_VALUE_CLOSE_RECOVERY } from "./call-types";
import { isPotentialGlm5ToolCallClosePrefix } from "./tag-scanning";

export type UnclosedGlm5Call =
  | { kind: "call"; parsed: Glm5CallSnapshot }
  /** The output ended inside an argument value: the value may be cut. */
  | { kind: "truncated" }
  | { kind: "invalid" };

/**
 * Removes a `</tool_call>` cut off at the very end of the output, including
 * the blanks the full tag allows (`</tool_call `, `</ tool_ca`).
 */
function stripCutToolCallClose(body: string): string {
  const start = body.lastIndexOf("<");
  if (start < 0) {
    return body;
  }
  return isPotentialGlm5ToolCallClosePrefix(body.slice(start))
    ? body.slice(0, start)
    : body;
}

/**
 * The final parse of a call whose `</tool_call>` never came, shared by the
 * generate and stream parsers. A call is kept only when its arguments are
 * complete (every `<arg_value>` has its `</arg_value>`) and just the outer
 * close is missing; a call cut inside a value is reported as truncated, even
 * when the cut value does not parse (`[1, 2`, `tr` for a boolean).
 */
export function parseUnclosedGlm5CallBody(options: {
  body: string;
  protocolOptions: ResolvedGlm5ProtocolOptions;
  tools: LanguageModelV4FunctionTool[];
}): UnclosedGlm5Call {
  const body = stripCutToolCallClose(options.body);
  const parsed = parseGlm5CallBody({
    body,
    closedBody: false,
    complete: true,
    protocolOptions: options.protocolOptions,
    tools: options.tools,
  });
  if (!parsed) {
    const prefix = parseGlm5CallBody({
      body,
      closedBody: false,
      complete: false,
      protocolOptions: options.protocolOptions,
      tools: options.tools,
    });
    return prefix?.hasPartialValue
      ? { kind: "truncated" }
      : { kind: "invalid" };
  }
  if (parsed.recoveries.includes(MISSING_VALUE_CLOSE_RECOVERY)) {
    return { kind: "truncated" };
  }
  return { kind: "call", parsed };
}
