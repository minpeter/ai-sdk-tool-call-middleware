const MAX_PATTERN_PROPERTY_REGEX_LENGTH = 128;
const MAX_BOUNDED_QUANTIFIER_POLYNOMIAL = 20;
const HEX_2_PATTERN = /^[0-9a-fA-F]{2}$/;
const HEX_4_PATTERN = /^[0-9a-fA-F]{4}$/;
const BRACE_QUANTIFIER_PATTERN = /^\{(\d+)(?:,(\d*))?\}/;
const OVERLAP_SAMPLE_CHARS = [
  "a",
  "Z",
  "0",
  "_",
  " ",
  "\t",
  "-",
  "/",
  ".",
  ":",
  "@",
  "!",
  "é",
  "한",
] as const;

interface ParsedQuantifier {
  readonly end: number;
  readonly isRepeating: boolean;
  readonly isVariable: boolean;
  readonly max: number;
  readonly min: number;
}

interface ParsedRegexAtom {
  readonly atom: string;
  readonly end: number;
  readonly literalChar?: string;
}

function compileRegexWithUnicodeFallback(pattern: string): RegExp | null {
  try {
    return new RegExp(pattern, "u");
  } catch {
    try {
      return new RegExp(pattern);
    } catch {
      return null;
    }
  }
}

function parseBraceQuantifier(
  pattern: string,
  index: number
): { end: number; max: number; min: number } | null {
  const match = BRACE_QUANTIFIER_PATTERN.exec(pattern.slice(index));
  if (!match?.[1]) {
    return null;
  }
  const min = Number(match[1]);
  let max = min;
  if (match[0].includes(",")) {
    max =
      match[2] && match[2].length > 0
        ? Number(match[2])
        : Number.POSITIVE_INFINITY;
  }
  return { end: index + match[0].length - 1, max, min };
}

function parseRegexQuantifier(
  pattern: string,
  index: number
): ParsedQuantifier | null {
  if (index >= pattern.length) {
    return null;
  }
  const ch = pattern.charAt(index);
  let bounds: { end: number; max: number; min: number } | null = null;
  if (ch === "*") {
    bounds = { end: index, max: Number.POSITIVE_INFINITY, min: 0 };
  } else if (ch === "+") {
    bounds = { end: index, max: Number.POSITIVE_INFINITY, min: 1 };
  } else if (ch === "?") {
    bounds = { end: index, max: 1, min: 0 };
  } else if (ch === "{") {
    bounds = parseBraceQuantifier(pattern, index);
  }
  if (!bounds) {
    return null;
  }
  const end =
    pattern.charAt(bounds.end + 1) === "?" ? bounds.end + 1 : bounds.end;
  return {
    end,
    isRepeating: bounds.max > 1,
    isVariable: bounds.min !== bounds.max,
    max: bounds.max,
    min: bounds.min,
  };
}

function regexGroupPrefixEnd(pattern: string, groupStart: number): number {
  if (pattern.charAt(groupStart + 1) !== "?") {
    return groupStart;
  }
  const prefix = pattern.charAt(groupStart + 2);
  if (prefix === ":" || prefix === "=" || prefix === "!") {
    return groupStart + 2;
  }
  if (prefix === "<") {
    const lookbehindPrefix = pattern.charAt(groupStart + 3);
    if (lookbehindPrefix === "=" || lookbehindPrefix === "!") {
      return groupStart + 3;
    }
    const nameEnd = pattern.indexOf(">", groupStart + 3);
    if (nameEnd !== -1) {
      return nameEnd;
    }
  }
  return groupStart;
}

function findCharClassEnd(pattern: string, start: number): number | null {
  let escaped = false;
  for (let index = start + 1; index < pattern.length; index += 1) {
    const ch = pattern.charAt(index);
    if (escaped) {
      escaped = false;
      continue;
    }
    if (ch === "\\") {
      escaped = true;
      continue;
    }
    if (ch === "]") {
      return index;
    }
  }
  return null;
}

function readEscapedAtom(
  pattern: string,
  index: number
): ParsedRegexAtom | null {
  if (index + 1 >= pattern.length) {
    return null;
  }
  const next = pattern.charAt(index + 1);
  if (
    (next === "p" || next === "P" || next === "u") &&
    pattern.charAt(index + 2) === "{"
  ) {
    const close = pattern.indexOf("}", index + 3);
    if (close !== -1) {
      return { atom: pattern.slice(index, close + 1), end: close };
    }
  }
  if (next === "x" && index + 3 < pattern.length) {
    const hex = pattern.slice(index + 2, index + 4);
    if (HEX_2_PATTERN.test(hex)) {
      return {
        atom: pattern.slice(index, index + 4),
        end: index + 3,
        literalChar: String.fromCharCode(Number.parseInt(hex, 16)),
      };
    }
  }
  if (next === "u" && index + 5 < pattern.length) {
    const hex = pattern.slice(index + 2, index + 6);
    if (HEX_4_PATTERN.test(hex)) {
      return {
        atom: pattern.slice(index, index + 6),
        end: index + 5,
        literalChar: String.fromCharCode(Number.parseInt(hex, 16)),
      };
    }
  }
  const isShorthandClass = "dDsSwWbB".includes(next);
  const literalMap: Record<string, string> = {
    f: "\f",
    n: "\n",
    r: "\r",
    t: "\t",
    v: "\v",
  };
  return {
    atom: pattern.slice(index, index + 2),
    end: index + 1,
    ...(isShorthandClass ? {} : { literalChar: literalMap[next] ?? next }),
  };
}

function readAtom(pattern: string, index: number): ParsedRegexAtom | null {
  const ch = pattern.charAt(index);
  if (ch === "\\") {
    return readEscapedAtom(pattern, index);
  }
  if (ch === "[") {
    const classEnd = findCharClassEnd(pattern, index);
    return classEnd === null
      ? null
      : { atom: pattern.slice(index, classEnd + 1), end: classEnd };
  }
  if (ch === "(" || ch === ")" || ch === "|" || ch === "^" || ch === "$") {
    return null;
  }
  if (ch === ".") {
    return { atom: ".", end: index };
  }
  return { atom: ch, end: index, literalChar: ch };
}

function atomCanMatchChar(atom: ParsedRegexAtom, ch: string): boolean {
  if (atom.atom === ".") {
    return ch !== "\n" && ch !== "\r";
  }
  if (atom.literalChar !== undefined) {
    return atom.literalChar === ch;
  }
  const compiled = compileRegexWithUnicodeFallback(`^(?:${atom.atom})$`);
  return compiled ? compiled.test(ch) : true;
}

function atomsCanOverlap(
  left: ParsedRegexAtom,
  right: ParsedRegexAtom
): boolean {
  if (left.atom === right.atom || left.atom === "." || right.atom === ".") {
    return true;
  }
  if (left.literalChar !== undefined) {
    return atomCanMatchChar(right, left.literalChar);
  }
  if (right.literalChar !== undefined) {
    return atomCanMatchChar(left, right.literalChar);
  }
  const leftRe = compileRegexWithUnicodeFallback(`^(?:${left.atom})$`);
  const rightRe = compileRegexWithUnicodeFallback(`^(?:${right.atom})$`);
  if (!(leftRe && rightRe)) {
    return true;
  }
  return OVERLAP_SAMPLE_CHARS.some(
    (sample) => leftRe.test(sample) && rightRe.test(sample)
  );
}

function isSafeDelimitedGroupBody(body: string): boolean {
  if (body.length === 0) {
    return false;
  }
  const tokens: Array<{
    readonly atom: ParsedRegexAtom;
    readonly quantified: boolean;
  }> = [];
  for (let index = 0; index < body.length; index += 1) {
    const atom = readAtom(body, index);
    if (!atom) {
      return false;
    }
    const quant = parseRegexQuantifier(body, atom.end + 1);
    tokens.push({ atom, quantified: quant !== null });
    index = quant ? quant.end : atom.end;
  }
  const [first] = tokens;
  if (
    !first ||
    first.quantified ||
    first.atom.literalChar === undefined ||
    tokens.length < 2
  ) {
    return false;
  }
  const delimiter = first.atom.literalChar;
  let quantifiedCount = 0;
  for (let index = 1; index < tokens.length; index += 1) {
    const token = tokens[index];
    if (!token) {
      return false;
    }
    if (token.quantified) {
      quantifiedCount += 1;
    }
    if (atomCanMatchChar(token.atom, delimiter)) {
      return false;
    }
  }
  return quantifiedCount === 1;
}

function hasBackreference(pattern: string): boolean {
  let escaped = false;
  let inCharClass = false;
  for (let index = 0; index < pattern.length; index += 1) {
    const ch = pattern.charAt(index);
    if (escaped) {
      if (
        !inCharClass &&
        ((ch >= "1" && ch <= "9") ||
          (ch === "k" && pattern.charAt(index + 1) === "<"))
      ) {
        return true;
      }
      escaped = false;
      continue;
    }
    if (ch === "\\") {
      escaped = true;
      continue;
    }
    if (ch === "[" && !inCharClass) {
      inCharClass = true;
    } else if (ch === "]" && inCharClass) {
      inCharClass = false;
    }
  }
  return false;
}

interface RegexGroupFrame {
  readonly bodyStart: number;
  hasAlternation: boolean;
  hasNestedGroup: boolean;
  hasQuantifier: boolean;
}

function consumeTrailingQuantifierForFrame(
  pattern: string,
  endIndex: number,
  stack: readonly RegexGroupFrame[]
): number {
  const quant = parseRegexQuantifier(pattern, endIndex + 1);
  if (!quant) {
    return endIndex;
  }
  const frame = stack.at(-1);
  if (frame && (quant.isVariable || quant.isRepeating)) {
    frame.hasQuantifier = true;
  }
  return quant.end;
}

function closeNestedGroupFrame(
  pattern: string,
  index: number,
  stack: RegexGroupFrame[]
): { nextIndex: number; risky: boolean } {
  const closed = stack.pop();
  if (!closed) {
    return { nextIndex: index, risky: false };
  }
  const parent = stack.at(-1);
  const quant = parseRegexQuantifier(pattern, index + 1);
  if (quant?.isRepeating) {
    const body = pattern.slice(closed.bodyStart, index);
    const safeDelimited =
      !(closed.hasAlternation || closed.hasNestedGroup) &&
      isSafeDelimitedGroupBody(body);
    if (!safeDelimited && (closed.hasAlternation || closed.hasQuantifier)) {
      return { nextIndex: quant.end, risky: true };
    }
    if (parent) {
      parent.hasNestedGroup = true;
      parent.hasQuantifier = true;
    }
    return { nextIndex: quant.end, risky: false };
  }
  if (parent) {
    parent.hasNestedGroup = true;
    parent.hasAlternation = parent.hasAlternation || closed.hasAlternation;
    parent.hasQuantifier =
      parent.hasQuantifier ||
      closed.hasQuantifier ||
      Boolean(quant?.isVariable);
  }
  return { nextIndex: quant ? quant.end : index, risky: false };
}

function stepNestedQuantifierToken(
  pattern: string,
  index: number,
  stack: RegexGroupFrame[]
): { nextIndex: number; risky: boolean; stop: boolean } {
  const ch = pattern.charAt(index);
  if (ch === "\\") {
    const escaped = readEscapedAtom(pattern, index);
    const atomEnd = escaped ? escaped.end : index + 1;
    return {
      nextIndex: consumeTrailingQuantifierForFrame(pattern, atomEnd, stack),
      risky: false,
      stop: false,
    };
  }
  if (ch === "[") {
    const classEnd = findCharClassEnd(pattern, index);
    if (classEnd === null) {
      return { nextIndex: index, risky: false, stop: true };
    }
    return {
      nextIndex: consumeTrailingQuantifierForFrame(pattern, classEnd, stack),
      risky: false,
      stop: false,
    };
  }
  if (ch === "(") {
    const prefixEnd = regexGroupPrefixEnd(pattern, index);
    stack.push({
      bodyStart: prefixEnd + 1,
      hasAlternation: false,
      hasNestedGroup: false,
      hasQuantifier: false,
    });
    return { nextIndex: prefixEnd, risky: false, stop: false };
  }
  if (ch === ")" && stack.length > 0) {
    const closed = closeNestedGroupFrame(pattern, index, stack);
    return { ...closed, stop: false };
  }
  if (ch === "|") {
    const frame = stack.at(-1);
    if (frame) {
      frame.hasAlternation = true;
    }
    return { nextIndex: index, risky: false, stop: false };
  }
  return {
    nextIndex: consumeTrailingQuantifierForFrame(pattern, index, stack),
    risky: false,
    stop: false,
  };
}

function hasNestedQuantifierRisk(pattern: string): boolean {
  const stack: RegexGroupFrame[] = [];
  for (let index = 0; index < pattern.length; index += 1) {
    const step = stepNestedQuantifierToken(pattern, index, stack);
    if (step.risky) {
      return true;
    }
    if (step.stop) {
      return false;
    }
    index = step.nextIndex;
  }
  return false;
}

function stepAdjacentGroupBoundary(
  pattern: string,
  index: number,
  prevStack: Array<ParsedRegexAtom | null>
): number | null {
  const ch = pattern.charAt(index);
  if (ch === "(") {
    prevStack[prevStack.length - 1] = null;
    prevStack.push(null);
    return regexGroupPrefixEnd(pattern, index);
  }
  if (ch === ")") {
    if (prevStack.length > 1) {
      prevStack.pop();
    }
    prevStack[prevStack.length - 1] = null;
    const quant = parseRegexQuantifier(pattern, index + 1);
    return quant ? quant.end : index;
  }
  if (ch === "|" || ch === "^" || ch === "$") {
    prevStack[prevStack.length - 1] = null;
    return index;
  }
  return null;
}

function hasAdjacentRepeatedQuantifiedAtoms(pattern: string): boolean {
  const prevStack: Array<ParsedRegexAtom | null> = [null];

  for (let index = 0; index < pattern.length; index += 1) {
    const boundaryEnd = stepAdjacentGroupBoundary(pattern, index, prevStack);
    if (boundaryEnd !== null) {
      index = boundaryEnd;
      continue;
    }
    const atom = readAtom(pattern, index);
    if (!atom) {
      prevStack[prevStack.length - 1] = null;
      continue;
    }
    const quant = parseRegexQuantifier(pattern, atom.end + 1);
    if (quant?.isVariable && quant.max > MAX_BOUNDED_QUANTIFIER_POLYNOMIAL) {
      const previous = prevStack.at(-1);
      if (previous && atomsCanOverlap(previous, atom)) {
        return true;
      }
      prevStack[prevStack.length - 1] = atom;
      index = quant.end;
      continue;
    }
    prevStack[prevStack.length - 1] = null;
    index = quant ? quant.end : atom.end;
  }

  return false;
}

export function compileSafePatternPropertyRegex(
  pattern: string
): RegExp | null {
  if (
    pattern.length > MAX_PATTERN_PROPERTY_REGEX_LENGTH ||
    hasBackreference(pattern) ||
    hasNestedQuantifierRisk(pattern) ||
    hasAdjacentRepeatedQuantifiedAtoms(pattern)
  ) {
    return null;
  }
  return compileRegexWithUnicodeFallback(pattern);
}

/**
 * Gets all schemas from patternProperties that match the given key.
 *
 * @param patternProperties - The patternProperties object from a JSON Schema
 * @param key - The property key to match against patterns
 * @returns Array of schemas whose patterns match the key
 *
 * @remarks
 * **Security consideration**: This function executes regex patterns from the schema.
 * In typical usage (AI SDK tool parsing), schemas come from trusted application code.
 * However, if schemas can originate from untrusted sources, be aware of potential
 * ReDoS (Regular Expression Denial of Service) with malicious patterns like `(a+)+$`.
 * Consider adding regex timeout or safe-regex validation if processing untrusted schemas.
 */

export function getPatternSchemasForKey(
  patternProperties: unknown,
  key: string
): unknown[] {
  if (
    !patternProperties ||
    typeof patternProperties !== "object" ||
    Array.isArray(patternProperties)
  ) {
    return [];
  }
  const schemas: unknown[] = [];
  for (const [pattern, schema] of Object.entries(
    patternProperties as Record<string, unknown>
  )) {
    const regex = compileSafePatternPropertyRegex(pattern);
    if (regex?.test(key)) {
      schemas.push(schema);
    }
  }
  return schemas;
}
