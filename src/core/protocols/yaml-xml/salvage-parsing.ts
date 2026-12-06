import { isPrototypeSensitiveKey } from "../../../shared/prototype-keys";
import { decodeIfFullyXmlEscaped } from "../../../shared/xml-escape";
import { XML_NAME_SOURCE } from "../../../shared/xml-name";

const XML_CHILD_CLOSED_LINE_REGEX = new RegExp(
  `^<(${XML_NAME_SOURCE})\\s*>([^<]*)<\\/\\1\\s*>$`,
  "u"
);
const XML_CHILD_OPEN_LINE_REGEX = new RegExp(
  `^<(${XML_NAME_SOURCE})\\s*>([^<]*\\S[^<]*|\\S)$`,
  "u"
);
const SCHEMA_KEYED_LINE_RE = new RegExp(
  `^(${XML_NAME_SOURCE})\\s*:\\s?(.*)$`,
  "u"
);
const BLOCK_SCALAR_VALUE_HEADER_RE = /^([|>])([1-9+-]{0,2})([ \t]+#.*)?$/;
const BLOCK_INDENT_DIGIT_RE = /[1-9]/;
const LINE_SPLIT_RE = /\r?\n/;

export type ParseMappingFn = (yaml: string) => {
  value: Record<string, unknown> | null;
  errors: string[];
};

function mergeXmlChildArg(
  args: Record<string, unknown>,
  key: string,
  value: string
): void {
  const existing = args[key];
  if (existing === undefined) {
    args[key] = value;
  } else if (Array.isArray(existing)) {
    existing.push(value);
  } else {
    args[key] = [existing, value];
  }
}

export function parseXmlChildrenAsArgs(
  content: string
): Record<string, unknown> | null {
  const lines = content
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
  if (lines.length === 0 || !lines[0].startsWith("<")) {
    return null;
  }

  const args: Record<string, unknown> = {};
  for (const line of lines) {
    const match =
      XML_CHILD_CLOSED_LINE_REGEX.exec(line) ??
      XML_CHILD_OPEN_LINE_REGEX.exec(line);
    if (!match) {
      return null;
    }
    const [, key] = match;
    if (isPrototypeSensitiveKey(key)) {
      return null;
    }
    mergeXmlChildArg(
      args,
      key,
      decodeIfFullyXmlEscaped((match[2] ?? "").trim())
    );
  }

  return args;
}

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

function blockScalarIndentPad(indicators: string | undefined): string {
  const indentDigit = BLOCK_INDENT_DIGIT_RE.exec(indicators ?? "");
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

function isSingleLineQuotedScalar(
  trimmed: string,
  extraCount: number
): boolean {
  if (extraCount !== 0) {
    return false;
  }
  return (
    (trimmed.startsWith('"') && trimmed.endsWith('"')) ||
    (trimmed.startsWith("'") && trimmed.endsWith("'"))
  );
}

function parseSingleYamlEntry(
  yaml: string,
  key: string,
  parseMapping: ParseMappingFn
): {
  ok: boolean;
  value?: unknown;
} {
  const parsed = parseMapping(yaml);
  if (
    parsed.errors.length === 0 &&
    parsed.value !== null &&
    Object.hasOwn(parsed.value, key)
  ) {
    return { ok: true, value: parsed.value[key] };
  }
  return { ok: false };
}

function parseSalvagedSchemaEntryValue(
  key: string,
  firstLine: string,
  extraLines: string[],
  parseMapping: ParseMappingFn
): unknown {
  const rawJoined = (firstLine ? [firstLine, ...extraLines] : extraLines).join(
    "\n"
  );
  const trimmedFirst = firstLine.trim();
  const headerMatch = BLOCK_SCALAR_VALUE_HEADER_RE.exec(trimmedFirst);
  const sectionYaml =
    extraLines.length === 0
      ? `${key}: ${firstLine}`
      : `${key}: ${firstLine}\n${extraLines.join("\n")}`;

  const direct = parseSingleYamlEntry(sectionYaml, key, parseMapping);
  if (
    direct.ok &&
    (typeof direct.value !== "string" ||
      headerMatch !== null ||
      isSingleLineQuotedScalar(trimmedFirst, extraLines.length))
  ) {
    return direct.value;
  }
  if (headerMatch !== null && extraLines.length > 0) {
    const pad = blockScalarIndentPad(headerMatch[2]);
    const indented = extraLines.map((line) =>
      line.length > 0 ? `${pad}${line}` : line
    );
    const reparsed = parseSingleYamlEntry(
      `${key}: ${firstLine}\n${indented.join("\n")}`,
      key,
      parseMapping
    );
    if (reparsed.ok) {
      return reparsed.value;
    }
  }
  return rawJoined;
}

export function parseSchemaKeyedRawStrings(
  content: string,
  schemaPropNames: Set<string> | null,
  parseMapping: ParseMappingFn
): Record<string, unknown> | null {
  if (!schemaPropNames || schemaPropNames.size === 0) {
    return null;
  }

  const lines = content.split(LINE_SPLIT_RE);
  const args: Record<string, unknown> = {};
  let currentKey: string | null = null;
  let currentFirstLine = "";
  let currentExtraLines: string[] = [];
  let matchedKeys = 0;

  const flush = () => {
    if (currentKey !== null) {
      args[currentKey] = parseSalvagedSchemaEntryValue(
        currentKey,
        currentFirstLine,
        currentExtraLines,
        parseMapping
      );
    }
  };

  for (const line of lines) {
    const match = SCHEMA_KEYED_LINE_RE.exec(line);
    if (match?.[1] && schemaPropNames.has(match[1])) {
      flush();
      [, currentKey] = match;
      currentFirstLine = match[2] ?? "";
      currentExtraLines = [];
      matchedKeys += 1;
    } else if (currentKey !== null) {
      currentExtraLines.push(line);
    } else if (line.trim().length > 0) {
      return null;
    }
  }
  flush();

  return matchedKeys > 0 ? args : null;
}
