import type {
  LanguageModelV4FunctionTool,
  LanguageModelV4ToolCall,
} from "@ai-sdk/provider";
import {
  decodeKExaone2HistoryKey,
  isKExaone2HistoryNumber,
} from "../../utils/codecs/k-exaone-2-lossless-json";
import { stringifyKExaone2NativeJson } from "../../utils/codecs/k-exaone-2-native-json";
import {
  renderQwen3CoderParamValueText,
  renderQwen3CoderTagOpen,
} from "../../utils/codecs/qwen3coder-call-markup";
import type { TCMProtocol } from "../protocol-interface";
import { qwen3CoderProtocol } from "../qwen3coder/protocol";
import { parseKExaoneToolCallInput } from "./tool-call-input";

/**
 * Format lineage (K-EXAONE-2.0 only):
 * - Call markup: `<tool_call>/<function=name>/<parameter=key>` (Qwen3-Coder family)
 * - Declarations: `<tool>{json}</tool>`; results: `<tool_result>`
 * - Not for earlier EXAONE / K-EXAONE-236B JSON-in-`<tool_call>` templates
 * - Template: LGAI-EXAONE/K-EXAONE-2.0-750B-A37B chat_template.jinja
 *
 * Composes `qwen3CoderProtocol()` as a black-box parser/streamer while
 * overriding only K-EXAONE-2.0-specific `formatToolCall`, which writes the
 * template's native history bytes (see formatKExaone2ToolCall).
 * Reasoning stays provider-native (for Friendli, use `parse_reasoning: true`).
 */
function renderParameterValue(value: unknown): string {
  return typeof value === "string" ? value : stringifyKExaone2NativeJson(value);
}

/**
 * The pieces of a call the native template writes raw: piece 0 is the tool
 * name, then each parameter's name and value text. `safe` holds the pieces
 * written in the round-trip-safe Qwen3-Coder form instead (a quoted name,
 * a value in CDATA); every other piece is written as the template does.
 */
function renderKExaone2ToolCall(
  toolName: string,
  parameters: [name: string, valueText: string][],
  safe: ReadonlySet<number>
): string {
  const functionOpen = safe.has(0)
    ? renderQwen3CoderTagOpen("function", toolName)
    : `<function=${toolName}>`;
  const parameterBlocks = parameters.map(([name, valueText], index) => {
    const open = safe.has(2 * index + 1)
      ? renderQwen3CoderTagOpen("parameter", name)
      : `<parameter=${name}>`;
    const value = safe.has(2 * index + 2)
      ? renderQwen3CoderParamValueText(valueText)
      : valueText;
    return `\n${open}\n${value}\n</parameter>`;
  });
  return `<tool_call>\n${functionOpen}${parameterBlocks.join("")}\n</function>\n</tool_call>`;
}

/** Pieces whose round-trip-safe form differs from the native bytes. */
function piecesWithSafeForm(
  toolName: string,
  parameters: [name: string, valueText: string][]
): number[] {
  const pieces: number[] = [];
  if (
    renderQwen3CoderTagOpen("function", toolName) !== `<function=${toolName}>`
  ) {
    pieces.push(0);
  }
  for (const [index, [name, valueText]] of parameters.entries()) {
    if (renderQwen3CoderTagOpen("parameter", name) !== `<parameter=${name}>`) {
      pieces.push(2 * index + 1);
    }
    if (renderQwen3CoderParamValueText(valueText) !== valueText) {
      pieces.push(2 * index + 2);
    }
  }
  return pieces;
}

const historyParser = qwen3CoderProtocol();

/**
 * Whether the shared parser reads `text` back as exactly this call: the
 * same tool name and each parameter's exact value text. Every parameter is
 * typed as a string, so the check compares text, not coerced values.
 */
function parsesBackExactly(
  text: string,
  toolName: string,
  parameters: [name: string, valueText: string][]
): boolean {
  const tool: LanguageModelV4FunctionTool = {
    type: "function",
    name: toolName,
    inputSchema: {
      type: "object",
      properties: Object.fromEntries(
        parameters.map(([name]) => [name, { type: "string" }])
      ),
    },
  };
  try {
    const parts = historyParser.parseGeneratedText({ text, tools: [tool] });
    const [call] = parts;
    if (
      parts.length !== 1 ||
      call?.type !== "tool-call" ||
      call.toolName !== toolName
    ) {
      return false;
    }
    return (
      JSON.stringify(JSON.parse(call.input)) ===
      JSON.stringify(Object.fromEntries(parameters))
    );
  } catch {
    // A probe that throws (e.g. on prototype-sensitive structured text) just
    // means this form does not round-trip; formatting must not abort.
    return false;
  }
}

/**
 * Per-piece minimization reparses the whole call once per candidate; past
 * this many candidates every candidate takes the round-trip-safe form, so
 * formatting stays bounded on large histories.
 */
const MAX_PER_PIECE_PROBES = 8;

/**
 * Writes a call in the native template's bytes (`<function=name>`,
 * `<parameter=name>`, raw values, native JSON for non-strings). Only a piece
 * whose native form the parser would not read back (a value holding
 * `</parameter>` or a call opener, a value it would decode as XML-escaped
 * such as `Tom &amp; Jerry`, a name with whitespace or `/`, …) takes the
 * round-trip-safe form, so parse(formatToolCall(call)) returns the call.
 * The parser decides: names and values it reads back raw stay native even
 * when they contain markup-like text.
 */
function formatKExaone2ToolCall(toolCall: LanguageModelV4ToolCall): string {
  const input = parseKExaoneToolCallInput(toolCall.input);
  const entries: [string, unknown][] =
    typeof input === "object" &&
    input !== null &&
    !Array.isArray(input) &&
    !isKExaone2HistoryNumber(input)
      ? Object.entries(input).map(([name, value]) => [
          decodeKExaone2HistoryKey(name),
          value,
        ])
      : [["input", input]];
  const { toolName } = toolCall;
  const parameters = entries.map(([name, value]): [string, string] => [
    name,
    renderParameterValue(value),
  ]);
  const candidates = piecesWithSafeForm(toolName, parameters);
  const native = renderKExaone2ToolCall(toolName, parameters, new Set());
  if (
    candidates.length === 0 ||
    parsesBackExactly(native, toolName, parameters)
  ) {
    return native;
  }
  const allSafe = new Set(candidates);
  if (candidates.length > MAX_PER_PIECE_PROBES) {
    return renderKExaone2ToolCall(toolName, parameters, allSafe);
  }
  // A piece stays native when the call still parses back with it native and
  // every other candidate safe.
  const needsSafe = new Set(
    candidates.filter((piece) => {
      const others = new Set(allSafe);
      others.delete(piece);
      return !parsesBackExactly(
        renderKExaone2ToolCall(toolName, parameters, others),
        toolName,
        parameters
      );
    })
  );
  const mixed = renderKExaone2ToolCall(toolName, parameters, needsSafe);
  return needsSafe.size === allSafe.size ||
    parsesBackExactly(mixed, toolName, parameters)
    ? mixed
    : renderKExaone2ToolCall(toolName, parameters, allSafe);
}

export const kExaone2Protocol = (): TCMProtocol => ({
  ...qwen3CoderProtocol(),
  formatToolCall(toolCall) {
    return formatKExaone2ToolCall(toolCall);
  },
});
