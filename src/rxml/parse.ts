import { parse as parseCore } from "./core/parser";
import type { ParseOptions } from "./core/types";
import { RXMLParseError } from "./errors/types";
import {
  applyHeuristicPipeline,
  createIntermediateCall,
  defaultPipelineConfig,
} from "./heuristics";

const PRIVATE_USE_FIRST = 0xe0_00;
const PRIVATE_USE_LAST = 0xf8_ff;

/**
 * A character absent from `xml` that repairs write in place of a literal `<`
 * (so the tokenizer reads it as text) and that is turned back into `<` after
 * parsing. Unlike `&lt;`, it cannot collide with what the model wrote, so
 * values keep their entities exactly as written.
 */
function chooseLiteralLtMarker(xml: string): string | undefined {
  for (let code = PRIVATE_USE_FIRST; code <= PRIVATE_USE_LAST; code += 1) {
    const marker = String.fromCharCode(code);
    if (!xml.includes(marker)) {
      return marker;
    }
  }
}

function restoreLiteralLt(value: unknown, marker: string): unknown {
  if (typeof value === "string") {
    return value.includes(marker) ? value.split(marker).join("<") : value;
  }
  if (Array.isArray(value)) {
    return value.map((item) => restoreLiteralLt(item, marker));
  }
  if (value && typeof value === "object") {
    const record = value as Record<string, unknown>;
    for (const key of Object.keys(record)) {
      record[key] = restoreLiteralLt(record[key], marker);
    }
  }
  return value;
}

export function parse(
  xml: string,
  schema: unknown,
  options: ParseOptions = {}
): Record<string, unknown> {
  if (!options.repair) {
    return parseCore(xml, schema, options);
  }

  const baseOptions: ParseOptions = {
    ...options,
    repair: false,
  };

  const ctx = createIntermediateCall("", xml, schema);
  const literalLtMarker = chooseLiteralLtMarker(xml);
  if (literalLtMarker !== undefined) {
    ctx.meta = { ...ctx.meta, literalLtMarker };
  }
  const result = applyHeuristicPipeline(ctx, defaultPipelineConfig, {
    parse: (raw, s) => parseCore(raw, s, baseOptions),
    onError: options.onError,
    maxReparses: options.maxReparses,
  });

  if (result.parsed !== null) {
    const parsed = result.parsed as Record<string, unknown>;
    return literalLtMarker === undefined
      ? parsed
      : (restoreLiteralLt(parsed, literalLtMarker) as Record<string, unknown>);
  }

  const [error] = result.errors;
  throw new RXMLParseError("Failed to parse XML with repair heuristics", error);
}
