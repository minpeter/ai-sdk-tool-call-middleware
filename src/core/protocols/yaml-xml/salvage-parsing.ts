import { XML_NAME_SOURCE } from "../../../shared/xml-name";

const SCHEMA_KEYED_LINE_RE = new RegExp(
  `^(${XML_NAME_SOURCE})\\s*:\\s?(.*)$`,
  "u"
);
const BLOCK_SCALAR_VALUE_HEADER_RE = /^([|>])([1-9+-]{0,2})([ \t]+#.*)?$/;
const BLOCK_INDENT_DIGIT_RE = /[1-9]/;
const LINE_SPLIT_RE = /\r?\n/;

interface BlockScalarHeader {
  comment: string;
  indicators: string;
  key: string;
  style: string;
}

function matchBlockScalarHeader(
  line: string,
  schemaPropNames: Set<string>
): BlockScalarHeader | null {
  const match = SCHEMA_KEYED_LINE_RE.exec(line);
  const key = match?.[1];
  if (!(key && schemaPropNames.has(key))) {
    return null;
  }
  const headerMatch = BLOCK_SCALAR_VALUE_HEADER_RE.exec(
    (match[2] ?? "").trim()
  );
  if (!headerMatch) {
    return null;
  }
  return {
    key,
    style: headerMatch[1] ?? "|",
    indicators: headerMatch[2] ?? "",
    comment: headerMatch[3] ?? "",
  };
}

function blockScalarIndentPad(indicators: string): string {
  const indentDigit = BLOCK_INDENT_DIGIT_RE.exec(indicators);
  return " ".repeat(indentDigit ? Number(indentDigit[0]) : 2);
}

function formatRepairedHeader(
  line: string,
  header: BlockScalarHeader,
  hasUnindentedLine: boolean
): string {
  if (!hasUnindentedLine || BLOCK_INDENT_DIGIT_RE.test(header.indicators)) {
    return line;
  }
  return `${header.key}: ${header.style}2${header.indicators}${header.comment}`;
}

function isNextSchemaKeyLine(
  line: string,
  currentKey: string,
  schemaPropNames: Set<string>
): boolean {
  const nextKeyMatch = SCHEMA_KEYED_LINE_RE.exec(line);
  return Boolean(
    nextKeyMatch?.[1] &&
      nextKeyMatch[1] !== currentKey &&
      schemaPropNames.has(nextKeyMatch[1])
  );
}

function scanBlockScalarRange(
  lines: string[],
  start: number,
  currentKey: string,
  schemaPropNames: Set<string>
): { end: number; hasUnindentedLine: boolean } {
  let i = start;
  let hasUnindentedLine = false;
  while (i < lines.length) {
    const bodyLine = lines[i] ?? "";
    if (isNextSchemaKeyLine(bodyLine, currentKey, schemaPropNames)) {
      break;
    }
    if (
      bodyLine.trim().length > 0 &&
      bodyLine[0] !== " " &&
      bodyLine[0] !== "\t"
    ) {
      hasUnindentedLine = true;
    }
    i += 1;
  }
  return { end: i, hasUnindentedLine };
}

export function repairUnindentedBlockScalars(
  normalized: string,
  schemaPropNames: Set<string> | null
): string | null {
  if (!schemaPropNames || schemaPropNames.size === 0) {
    return null;
  }
  const lines = normalized.split(LINE_SPLIT_RE);
  const out: string[] = [];
  let changed = false;
  let i = 0;

  while (i < lines.length) {
    const line = lines[i] ?? "";
    const header = matchBlockScalarHeader(line, schemaPropNames);
    if (!header) {
      out.push(line);
      i += 1;
      continue;
    }

    const pad = blockScalarIndentPad(header.indicators);
    const bodyStart = i + 1;
    const { end, hasUnindentedLine } = scanBlockScalarRange(
      lines,
      bodyStart,
      header.key,
      schemaPropNames
    );
    out.push(formatRepairedHeader(line, header, hasUnindentedLine));
    for (let j = bodyStart; j < end; j += 1) {
      const bodyLine = lines[j] ?? "";
      if (hasUnindentedLine && bodyLine.length > 0) {
        out.push(`${pad}${bodyLine}`);
        changed = true;
      } else {
        out.push(bodyLine);
      }
    }
    i = end;
  }

  return changed ? out.join("\n") : null;
}
