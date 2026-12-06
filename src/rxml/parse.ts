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
const PRIVATE_USE_COUNT = PRIVATE_USE_LAST - PRIVATE_USE_FIRST + 1;
const ENCODED_PUA_RE =
  /\\u([eE][0-9a-fA-F]{3}|[fF][0-8][0-9a-fA-F]{2})|&#x([eE][0-9a-fA-F]{3}|[fF][0-8][0-9a-fA-F]{2});|&#(5734[4-9]|573[5-9]\d|57[4-9]\d{2}|5[89]\d{3}|6[0-2]\d{3}|63[0-6]\d{2}|637[0-3]\d|6374[0-3]);/g;

function decodeEncodedPrivateUseChars(text: string): string {
  if (!(text.includes("\\u") || text.includes("&#"))) {
    return text;
  }
  return text.replace(
    ENCODED_PUA_RE,
    (_match, jsonHex?: string, xmlHex?: string, xmlDec?: string) => {
      let code: number;
      if (jsonHex !== undefined) {
        code = Number.parseInt(jsonHex, 16);
      } else if (xmlHex === undefined) {
        code = Number.parseInt(xmlDec ?? "0", 10);
      } else {
        code = Number.parseInt(xmlHex, 16);
      }
      return code >= PRIVATE_USE_FIRST && code <= PRIVATE_USE_LAST
        ? String.fromCharCode(code)
        : _match;
    }
  );
}

/** Marks which private-use characters occur in `text` (by offset). */
function privateUseCharsIn(text: string): Uint8Array {
  const seen = new Uint8Array(PRIVATE_USE_COUNT);
  for (let i = 0; i < text.length; i += 1) {
    const offset = text.charCodeAt(i) - PRIVATE_USE_FIRST;
    if (offset >= 0 && offset < PRIVATE_USE_COUNT) {
      seen[offset] = 1;
    }
  }
  return seen;
}

/**
 * Two different private-use characters that never occur next to each other
 * in `xml`. Since they differ, an occurrence of the pair in the repaired text
 * is always an inserted marker, never text around one.
 */
function chooseLiteralLtMarkerPair(xml: string): string | undefined {
  for (let first = 0; first < PRIVATE_USE_COUNT; first += 1) {
    const lead = String.fromCharCode(PRIVATE_USE_FIRST + first);
    const followers = new Uint8Array(PRIVATE_USE_COUNT);
    for (
      let at = xml.indexOf(lead);
      at !== -1;
      at = xml.indexOf(lead, at + 1)
    ) {
      const offset = xml.charCodeAt(at + 1) - PRIVATE_USE_FIRST;
      if (offset >= 0 && offset < PRIVATE_USE_COUNT) {
        followers[offset] = 1;
      }
    }
    for (let second = 0; second < PRIVATE_USE_COUNT; second += 1) {
      if (second !== first && followers[second] === 0) {
        return lead + String.fromCharCode(PRIVATE_USE_FIRST + second);
      }
    }
  }
}

/**
 * A marker absent from `xml` that repairs write in place of a literal `<`
 * (so the tokenizer reads it as text) and that is turned back into `<` after
 * parsing. Unlike `&lt;`, it cannot collide with what the model wrote, so
 * values keep their entities exactly as written. It is one private-use
 * character the text does not hold, or, when the text holds all of them, a
 * pair of them that never occurs in it.
 */
export function chooseLiteralLtMarker(xml: string): string | undefined {
  const decoded = decodeEncodedPrivateUseChars(xml);
  const first = String.fromCharCode(PRIVATE_USE_FIRST);
  if (!decoded.includes(first)) {
    return first;
  }
  const free = privateUseCharsIn(decoded).indexOf(0);
  return free === -1
    ? chooseLiteralLtMarkerPair(decoded)
    : String.fromCharCode(PRIVATE_USE_FIRST + free);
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
    const keys = Object.keys(record);
    if (keys.some((key) => key.includes(marker))) {
      const rebuilt = Object.create(Object.getPrototypeOf(record)) as Record<
        string,
        unknown
      >;
      for (const key of keys) {
        const restoredKey = key.includes(marker)
          ? key.split(marker).join("<")
          : key;
        Object.defineProperty(rebuilt, restoredKey, {
          configurable: true,
          enumerable: true,
          value: restoreLiteralLt(record[key], marker),
          writable: true,
        });
      }
      return rebuilt;
    }
    for (const key of keys) {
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

  const literalLtMarker = chooseLiteralLtMarker(xml);
  const baseOptions: ParseOptions = {
    ...options,
    literalLtMarker,
    repair: false,
  };

  const ctx = createIntermediateCall("", xml, schema);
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
    return literalLtMarker === undefined ||
      !result.rawSegment.includes(literalLtMarker)
      ? parsed
      : (restoreLiteralLt(parsed, literalLtMarker) as Record<string, unknown>);
  }

  const [error] = result.errors;
  throw new RXMLParseError("Failed to parse XML with repair heuristics", error);
}
