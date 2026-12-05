import type { LanguageModelV4FunctionTool } from "@ai-sdk/provider";
import { parseGlm5CallBody } from "./call-parser";
import type {
  Glm5CallSnapshot,
  ResolvedGlm5ProtocolOptions,
} from "./call-types";

const TOOL_CALL_NAME = "tool_call";
const MISSING_VALUE_CLOSE = "recovered-missing-arg-value-close";
/**
 * The start of a close tag, in the same blank-tolerant grammar as a whole
 * one (`< / tool_call >`): `<`, then optionally `/` and a name, then blanks.
 */
const CUT_CLOSE_TAG_RE = /^<\s*(?:\/\s*([a-z_]*)(\s*))?$/i;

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
  const match = CUT_CLOSE_TAG_RE.exec(body.slice(start));
  if (!match) {
    return body;
  }
  const name = (match[1] ?? "").toLowerCase();
  const blanksAfterName = (match[2] ?? "").length > 0;
  const isCutClose = blanksAfterName
    ? name === TOOL_CALL_NAME
    : TOOL_CALL_NAME.startsWith(name);
  return isCutClose ? body.slice(0, start) : body;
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
  if (parsed.recoveries.includes(MISSING_VALUE_CLOSE)) {
    return { kind: "truncated" };
  }
  return { kind: "call", parsed };
}
