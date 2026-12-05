import { wrapInCdata } from "./cdata";

/**
 * Markup the Qwen3Coder parsers read as structure: call and parameter tags
 * (open or close) and CDATA openers. A raw value containing any of it is
 * written inside CDATA so it parses back unchanged.
 */
const STRUCTURAL_MARKUP_RE =
  /<\s*\/?\s*(?:parameter|param|argument|arg|function|call|tool|invoke|tool_call)\b|<!\[CDATA\[/i;

/**
 * Renders a parameter value the way the native Qwen3-Coder format writes it:
 * raw, without XML entity escaping. Values that contain call markup are
 * wrapped in CDATA.
 */
export function formatQwen3CoderParamValueText(text: string): string {
  return STRUCTURAL_MARKUP_RE.test(text) ? wrapInCdata(text) : text;
}
