import { MAX_GLM5_CALL_BODY_LENGTH } from "./call-types";

export interface Glm5StructuralTag {
  closing: boolean;
  end: number;
  name: "arg_key" | "arg_value";
  start: number;
}

const ARG_TAG_RE = /<\s*(\/?)[ \t\r\n]*(arg_key|arg_value)[ \t\r\n]*>/gi;
const LINE_BREAK_RE = /[\r\n]/;
const NON_WHITESPACE_RE = /\S/;
const POTENTIAL_VALUE_TAGS = [
  "</arg_value>",
  "</arg_key>",
  "<arg_key>",
  "</tool_call>",
] as const;
/** A `</arg_key>` (and blanks) ending a partial value: maybe its close. */
const TRAILING_ARG_KEY_CLOSE_RE = /<\s*\/[ \t\r\n]*arg_key[ \t\r\n]*>\s*$/i;
const TRAILING_ARG_VALUE_CLOSE_RE = /<\s*\/[ \t\r\n]*arg_value[ \t\r\n]*>\s*$/i;
const TOOL_CALL_NAME = "tool_call";
/**
 * Prefix of a `</tool_call>` close tag in the same blank-tolerant grammar as a
 * complete one (`< / tool_call >`). Each transition uses disjoint character
 * classes so matching is strictly linear time on arbitrary whitespace.
 */
const POTENTIAL_TOOL_CALL_CLOSE_PREFIX_RE =
  /^<\s*(?:\/\s*(?:([A-Za-z_]+)(\s*))?)?$/u;
const MAX_GLM5_ARGUMENT_TAGS = 2048;

export function scanGlm5StructuralTags(
  text: string
): Glm5StructuralTag[] | null {
  const tags: Glm5StructuralTag[] = [];
  ARG_TAG_RE.lastIndex = 0;
  let match = ARG_TAG_RE.exec(text);
  while (match) {
    const start = match.index;
    tags.push({
      closing: match[1] === "/",
      end: start + match[0].length,
      name: (match[2] ?? "arg_key").toLowerCase() as Glm5StructuralTag["name"],
      start,
    });
    if (tags.length > MAX_GLM5_ARGUMENT_TAGS) {
      ARG_TAG_RE.lastIndex = 0;
      return null;
    }
    match = ARG_TAG_RE.exec(text);
  }
  ARG_TAG_RE.lastIndex = 0;
  return tags;
}

export function hasExplicitlyClosedGlm5TaggedBody(body: string): boolean {
  if (body.length > MAX_GLM5_CALL_BODY_LENGTH) {
    return false;
  }
  const tags = scanGlm5StructuralTags(body);
  if (!(tags && tags.length > 0 && tags.length % 4 === 0)) {
    return false;
  }
  const [firstTag] = tags;
  if (!(firstTag && body.slice(0, firstTag.start).trim().length > 0)) {
    return false;
  }

  let consumedUntil = firstTag.start;
  for (let index = 0; index < tags.length; index += 4) {
    const [keyOpen, keyClose, valueOpen, valueClose] = tags.slice(
      index,
      index + 4
    );
    const isLastQuad = index + 4 === tags.length;
    const isValidValueClose =
      Boolean(valueClose?.closing) &&
      (valueClose?.name === "arg_value" ||
        (!isLastQuad && valueClose?.name === "arg_key"));
    if (
      keyOpen?.name !== "arg_key" ||
      keyOpen.closing ||
      keyClose?.name !== "arg_key" ||
      !keyClose.closing ||
      valueOpen?.name !== "arg_value" ||
      valueOpen.closing ||
      !isValidValueClose ||
      !valueClose ||
      body.slice(consumedUntil, keyOpen.start).trim().length > 0 ||
      body.slice(keyOpen.end, keyClose.start).trim().length === 0 ||
      body.slice(keyClose.end, valueOpen.start).trim().length > 0
    ) {
      return false;
    }
    consumedUntil = valueClose.end;
  }
  return body.slice(consumedUntil).trim().length === 0;
}

/** True when the body ends with a `</arg_key>` (and blanks). */
export function endsWithGlm5ArgKeyClose(body: string): boolean {
  const trimmed = body.trimEnd();
  const start = trimmed.lastIndexOf("<");
  return start >= 0 && TRAILING_ARG_KEY_CLOSE_RE.test(trimmed.slice(start));
}

/** True when the body ends with a `</arg_value>` (and blanks). */
export function endsWithGlm5ArgValueClose(body: string): boolean {
  const trimmed = body.trimEnd();
  const start = trimmed.lastIndexOf("<");
  return start >= 0 && TRAILING_ARG_VALUE_CLOSE_RE.test(trimmed.slice(start));
}

/**
 * True when `text` is a valid non-complete prefix of a `</tool_call>` tag
 * (e.g. `<`, `</`, `</tool_ca`, `</ tool_call `).
 */
export function isPotentialGlm5ToolCallClosePrefix(text: string): boolean {
  const match = POTENTIAL_TOOL_CALL_CLOSE_PREFIX_RE.exec(text);
  if (!match) {
    return false;
  }
  const name = (match[1] ?? "").toLowerCase();
  return match[2] ? name === TOOL_CALL_NAME : TOOL_CALL_NAME.startsWith(name);
}

/**
 * True when `valueCloseIndex` closes the `<arg_value>` at `valueOpenIndex`
 * with no unclosed nested `<arg_value>` left open between them.
 */
export function isBalancedGlm5ValueClose(
  tags: Glm5StructuralTag[],
  valueOpenIndex: number,
  valueCloseIndex: number
): boolean {
  let depth = 1;
  for (let index = valueOpenIndex + 1; index <= valueCloseIndex; index += 1) {
    const tag = tags[index];
    if (tag?.name !== "arg_value") {
      continue;
    }
    depth = tag.closing ? depth - 1 : depth + 1;
    if (depth < 0 || (depth === 0 && index < valueCloseIndex)) {
      return false;
    }
  }
  return depth === 0;
}

export function findGlm5Tag(
  tags: Glm5StructuralTag[],
  from: number,
  name: Glm5StructuralTag["name"],
  closing: boolean
): number {
  for (let index = from; index < tags.length; index += 1) {
    const tag = tags[index];
    if (tag?.name === name && tag.closing === closing) {
      return index;
    }
  }
  return -1;
}

/**
 * The tag that closes the value opened before `from`: a `</arg_value>`
 * followed only by whitespace and then the next `<arg_key>` or the end of the
 * body. Models also close a value with `</arg_key>` by mistake
 * (`<arg_value>Paris</arg_key><arg_key>unit…`); that counts only when the
 * next `<arg_key>` follows, or when `closedBody` says the body ends at the
 * call's `</tool_call>`.
 */
function isStrayArgKeyCloseAfterValueClose(
  body: string,
  tags: Glm5StructuralTag[],
  index: number,
  closedBody: boolean
): boolean {
  const next = tags[index + 1];
  if (!(next?.name === "arg_key" && next.closing)) {
    return false;
  }
  const afterNext = tags[index + 2];
  const gapAfterNext = body.slice(next.end, afterNext?.start ?? body.length);
  const afterNextIsKeyOpen =
    afterNext?.name === "arg_key" && !afterNext.closing;
  return (
    gapAfterNext.trim().length === 0 &&
    (afterNextIsKeyOpen || (!afterNext && closedBody))
  );
}

export function findGlm5StructuralValueClose(
  body: string,
  tags: Glm5StructuralTag[],
  from: number,
  closedBody: boolean
): number {
  for (let index = from; index < tags.length; index += 1) {
    const tag = tags[index];
    if (!tag?.closing) {
      continue;
    }
    const next = tags[index + 1];
    const gap = body.slice(tag.end, next?.start ?? body.length);
    if (gap.trim().length > 0) {
      continue;
    }
    const nextIsKeyOpen = next?.name === "arg_key" && !next.closing;
    if (
      tag.name === "arg_value" &&
      (!next ||
        nextIsKeyOpen ||
        isStrayArgKeyCloseAfterValueClose(body, tags, index, closedBody))
    ) {
      return index;
    }
    if (tag.name === "arg_key" && (nextIsKeyOpen || (!next && closedBody))) {
      return index;
    }
  }
  return -1;
}

/**
 * How many trailing characters of a partial value may still turn into a
 * structural tag (or, for a complete `</arg_key>`, into the value's close),
 * so they are held back from streamed deltas.
 */
export function glm5PartialTagOverlap(value: string): number {
  const keyClose = TRAILING_ARG_KEY_CLOSE_RE.exec(value);
  if (keyClose) {
    return keyClose[0].length;
  }
  const lower = value.toLowerCase();
  let best = 0;
  for (const tag of POTENTIAL_VALUE_TAGS) {
    const max = Math.min(lower.length, tag.length - 1);
    for (let length = max; length > best; length -= 1) {
      if (lower.endsWith(tag.slice(0, length))) {
        best = length;
        break;
      }
    }
  }
  return best;
}

export function extractRawGlm5ToolName(options: {
  body: string;
  complete: boolean;
  tags: Glm5StructuralTag[];
}): { argsStart: number; rawName: string } | null {
  const nameStart = options.body.search(NON_WHITESPACE_RE);
  if (nameStart === -1) {
    return null;
  }
  const firstTagStart = options.tags[0]?.start ?? -1;
  const relativeNewline = options.body.slice(nameStart).search(LINE_BREAK_RE);
  const newline = relativeNewline >= 0 ? nameStart + relativeNewline : -1;
  const boundaries = [firstTagStart, newline].filter(
    (index) => index >= nameStart
  );
  if (boundaries.length === 0 && !options.complete) {
    return null;
  }
  const argsStart =
    boundaries.length > 0 ? Math.min(...boundaries) : options.body.length;
  const rawName = options.body.slice(nameStart, argsStart).trim();
  return rawName ? { argsStart, rawName } : null;
}
