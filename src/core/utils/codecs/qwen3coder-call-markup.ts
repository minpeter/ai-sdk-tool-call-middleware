import {
  decodeIfFullyXmlEscaped,
  escapeXmlMinimalAttr,
} from "../../../shared/xml-escape";

/**
 * Rendering of Qwen3-Coder-family call markup (`<tool_call>`,
 * `<function=…>`, `<parameter=…>`) for converted-text history
 * (`formatToolCall`) and prompt examples. It matches what the Qwen3Coder
 * parsers read back unchanged:
 * - values are raw, as the native Qwen3-Coder template writes them (no XML
 *   entity escaping);
 * - one layout newline after the open tag and one before the close tag,
 *   which the parser removes;
 * - a value the parser would otherwise read as markup, or decode as a value
 *   the model XML-escaped (`Tom &amp; Jerry`), goes inside CDATA, which the
 *   parser unwraps and never decodes.
 */

/** A `<value>…</value>` wrapper the parser removes from a whole value. */
export const QWEN3CODER_VALUE_ELEMENT_WRAPPER_RE =
  /^<value\s*>([\s\S]*)<\/value\s*>$/i;

/**
 * Markup the parsers read as structure: call and parameter tags (open or
 * close) and CDATA openers.
 */
const QWEN3CODER_STRUCTURAL_MARKUP_RE =
  /<\s*\/?\s*(?:parameter|param|argument|arg|arg_key|arg_value|function|call|tool|invoke|tool_call)\b|<!\[CDATA\[/i;

/** Names the shorthand `<function=name>` form carries without quotes. */
const QWEN3CODER_BARE_NAME_RE = /^[^\s<>/&"'=]+$/;

const CDATA_OPEN = "<![CDATA[";
const CDATA_CLOSE = "]]>";

/** Wraps `text` in CDATA, splitting any `]]>` across two sections. */
export function wrapInCdata(text: string): string {
  return `${CDATA_OPEN}${text.split(CDATA_CLOSE).join("]]]]><![CDATA[>")}${CDATA_CLOSE}`;
}

/**
 * A raw parameter value as written between the layout newlines: the text
 * itself, or the text in CDATA when the parser would otherwise read part of
 * it as markup (call tags, a CDATA opener, a whole-value `<value>` wrapper)
 * or decode it as fully XML-escaped (entities and no bare `<` or `&`). The
 * decoding check ignores the schema: JSON text that the parser keeps raw
 * takes CDATA too, which reads back the same either way.
 */
export function renderQwen3CoderParamValueText(text: string): string {
  return QWEN3CODER_STRUCTURAL_MARKUP_RE.test(text) ||
    QWEN3CODER_VALUE_ELEMENT_WRAPPER_RE.test(text.trim()) ||
    decodeIfFullyXmlEscaped(text) !== text
    ? wrapInCdata(text)
    : text;
}

/**
 * `<function=name>` / `<parameter=name>`, the unquoted form the native
 * template and the prompt use. Names that the bare form cannot carry
 * (whitespace, `/`, `>`, quotes, `&`, …) are quoted and attribute-escaped.
 */
export function renderQwen3CoderTagOpen(
  tagName: "function" | "parameter",
  name: string
): string {
  return QWEN3CODER_BARE_NAME_RE.test(name)
    ? `<${tagName}=${name}>`
    : `<${tagName}="${escapeXmlMinimalAttr(name, '"').replaceAll(">", "&gt;")}">`;
}

/** One `<parameter=name>` block holding an already-serialized value. */
export function renderQwen3CoderParameter(
  name: string,
  valueText: string
): string {
  return `${renderQwen3CoderTagOpen("parameter", name)}\n${renderQwen3CoderParamValueText(valueText)}\n</parameter>`;
}

/** A complete `<tool_call>` block with one `<function=…>` call. */
export function renderQwen3CoderToolCall(
  toolName: string,
  parameters: [name: string, valueText: string][]
): string {
  return [
    "<tool_call>",
    renderQwen3CoderTagOpen("function", toolName),
    ...parameters.map(([name, valueText]) =>
      renderQwen3CoderParameter(name, valueText)
    ),
    "</function>",
    "</tool_call>",
  ].join("\n");
}
