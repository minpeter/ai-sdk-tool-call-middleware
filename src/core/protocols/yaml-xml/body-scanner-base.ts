import {
  BACKSLASH,
  COLON,
  COMMA,
  DQUOTE,
  HASH,
  isBlank,
  LBRACE,
  LBRACKET,
  LF,
  LT,
  matchClosingTag,
  matchToolOpenTag,
  PARTIAL,
  RBRACE,
  RBRACKET,
  SQUOTE,
  skipBlanks,
} from "./body-tags";

export type YamlBodyScan =
  | { kind: "closed"; contentEnd: number; closeEnd: number }
  /** A tool tag at `contentEnd` starts a new call before this one closed. */
  | { kind: "interrupted"; contentEnd: number; complete: boolean }
  /** The text ended first. Only returned by final scans. */
  | { kind: "unclosed"; contentEnd: number; complete: boolean }
  /** More text could change the answer. Only returned by non-final scans. */
  | { kind: "pending" };

export const PENDING: YamlBodyScan = { kind: "pending" };
export const CONTINUE = "continue";
export type Step = YamlBodyScan | typeof CONTINUE;

export const MODE_LINE_START = 0;
export const MODE_PLAIN = 1;
export const MODE_DOUBLE = 2;
export const MODE_SINGLE = 3;
export const MODE_FLOW = 4;
export const MODE_SKIP_LINE = 5;
export const MODE_AFTER_KEY_QUOTE = 6;

export type ConstructMode =
  | typeof MODE_DOUBLE
  | typeof MODE_SINGLE
  | typeof MODE_FLOW;

/** What a line's value was: a one-line scalar, or anything else. */
export type LineKind = "scalar" | "other";

/**
 * State and the per-scalar modes of `YamlBodyScanner`: quoted, flow and plain
 * scalars, skipped block lines, and closing tags inside a line. Line
 * classification lives in the subclass.
 */
export abstract class YamlBodyScannerBase {
  protected readonly toolName: string;
  protected readonly toolNames: ReadonlySet<string>;

  protected pos: number;
  protected lineStart: number;
  protected mode = MODE_LINE_START;
  protected seenNewline = false;
  protected baseIndent = -1;
  protected lineKind: LineKind | null = null;
  protected lastKind: LineKind | null = null;
  /**
   * Progress on a line still being classified, so a resumed scan does not
   * re-read it: where the `- ` indicators end, where the key scan stopped,
   * where the value starts, and whether the line-start tag check is done.
   */
  protected lineScan: { q: number; column: number; seqItem: boolean } | null =
    null;
  protected keyScanAt = -1;
  protected valueScanAt = -1;
  protected lineStartTagChecked = false;
  /** The last non-empty run of blanks skipped, reused when scans resume. */
  protected blankRunFrom = -1;
  protected blankRunTo = -1;

  /** A `|`/`>` block scalar: lines indented deeper than this belong to it. */
  protected blockIndent = -1;

  /** An open quoted or flow scalar, which may continue on later lines. */
  protected construct: ConstructMode | null = null;
  protected constructIndent = 0;
  protected constructOpenedOnLine = false;
  protected quoteMayBeKey = false;
  protected keyColumn = 0;
  protected flowDepth = 0;
  protected flowQuote: number | null = null;
  protected flowTokenStart = true;

  /**
   * The first closing tag found in a plain value with text after it, or in
   * a comment.
   */
  protected ambiguousClose: { contentEnd: number; closeEnd: number } | null =
    null;
  /** The rest of the current line is a YAML comment (`# …`). */
  protected inComment = false;

  constructor(toolName: string, toolNames: ReadonlySet<string>, start = 0) {
    this.toolName = toolName;
    this.toolNames = toolNames;
    this.pos = start;
    this.lineStart = start;
  }

  /** The text ran out: wait for more, or end the body here. */
  protected outOfText(text: string, final: boolean): YamlBodyScan {
    if (!final) {
      return PENDING;
    }
    return this.endBody("unclosed", text.length, this.isCompleteAtEnd());
  }

  protected endBody(
    kind: "interrupted" | "unclosed",
    contentEnd: number,
    complete: boolean
  ): YamlBodyScan {
    if (this.ambiguousClose) {
      return { kind: "closed", ...this.ambiguousClose };
    }
    return { kind, contentEnd, complete };
  }

  /**
   * Only the closing tag may be missing: the body ended with a line break,
   * its last value was a one-line scalar, and no block, quoted or flow
   * scalar is still open.
   */
  protected isCompleteAtEnd(): boolean {
    return (
      this.mode === MODE_LINE_START &&
      this.construct === null &&
      this.blockIndent < 0 &&
      this.lastKind === "scalar"
    );
  }

  protected skip(text: string, from: number): number {
    const start = from === this.blankRunFrom ? this.blankRunTo : from;
    const p = skipBlanks(text, start);
    if (p > from) {
      this.blankRunFrom = from;
      this.blankRunTo = p;
    }
    return p;
  }

  protected resetLineScan(): void {
    this.lineScan = null;
    this.keyScanAt = -1;
    this.valueScanAt = -1;
  }

  protected endLine(nextLineStart: number): void {
    if (this.lineKind !== null) {
      this.lastKind = this.lineKind;
    }
    this.lineKind = null;
    this.resetLineScan();
    this.lineStartTagChecked = false;
    this.inComment = false;
    this.seenNewline = true;
    this.constructOpenedOnLine = false;
    this.pos = nextLineStart;
    this.lineStart = nextLineStart;
    this.mode = MODE_LINE_START;
  }

  protected enter(mode: number, at: number, lineKind?: LineKind): Step {
    if (lineKind !== undefined) {
      this.lineKind = lineKind;
    }
    this.resetLineScan();
    this.pos = at;
    this.mode = mode;
    return CONTINUE;
  }

  protected openQuote(
    quote: number,
    indent: number,
    resumeAt: number,
    mayBeKey: boolean
  ): void {
    this.construct = quote === DQUOTE ? MODE_DOUBLE : MODE_SINGLE;
    this.constructIndent = indent;
    this.constructOpenedOnLine = true;
    this.quoteMayBeKey = mayBeKey;
    this.enter(this.construct, resumeAt, "other");
  }

  protected openFlow(indent: number, resumeAt: number): void {
    this.construct = MODE_FLOW;
    this.constructIndent = indent;
    this.constructOpenedOnLine = true;
    this.flowDepth = 1;
    this.flowQuote = null;
    this.flowTokenStart = true;
    this.enter(MODE_FLOW, resumeAt, "other");
  }

  /** A quoted or flow scalar ended; the rest of its line is plain text. */
  protected closeConstruct(resumeAt: number): Step {
    const kind = this.constructOpenedOnLine ? "scalar" : "other";
    this.construct = null;
    return this.enter(MODE_PLAIN, resumeAt, kind);
  }

  protected quoteClosed(resumeAt: number): Step {
    if (this.quoteMayBeKey && this.constructOpenedOnLine) {
      return this.enter(MODE_AFTER_KEY_QUOTE, resumeAt);
    }
    return this.closeConstruct(resumeAt);
  }

  protected scanDouble(text: string, final: boolean): Step {
    for (let i = this.pos; i < text.length; i += 1) {
      const c = text.charCodeAt(i);
      if (c === BACKSLASH) {
        if (i + 1 >= text.length) {
          this.pos = i;
          return this.outOfText(text, final);
        }
        if (text.charCodeAt(i + 1) !== LF) {
          i += 1;
        }
      } else if (c === DQUOTE) {
        return this.quoteClosed(i + 1);
      } else if (c === LF) {
        this.endLine(i + 1);
        return CONTINUE;
      }
    }
    this.pos = text.length;
    return this.outOfText(text, final);
  }

  protected scanSingle(text: string, final: boolean): Step {
    for (let i = this.pos; i < text.length; i += 1) {
      const c = text.charCodeAt(i);
      if (c === SQUOTE) {
        if (i + 1 >= text.length && !final) {
          this.pos = i;
          return PENDING;
        }
        if (text.charCodeAt(i + 1) === SQUOTE) {
          i += 1;
          continue;
        }
        return this.quoteClosed(i + 1);
      }
      if (c === LF) {
        this.endLine(i + 1);
        return CONTINUE;
      }
    }
    this.pos = text.length;
    return this.outOfText(text, final);
  }

  /** Inside a quoted item of a flow collection; returns the index to resume at. */
  protected scanFlowQuote(
    text: string,
    i: number,
    final: boolean
  ): number | YamlBodyScan {
    const c = text.charCodeAt(i);
    if (this.flowQuote === DQUOTE && c === BACKSLASH) {
      if (i + 1 >= text.length) {
        this.pos = i;
        return this.outOfText(text, final);
      }
      return text.charCodeAt(i + 1) === LF ? i : i + 1;
    }
    if (c !== this.flowQuote) {
      return i;
    }
    if (c === SQUOTE) {
      if (i + 1 >= text.length && !final) {
        this.pos = i;
        return PENDING;
      }
      if (text.charCodeAt(i + 1) === SQUOTE) {
        return i + 1;
      }
    }
    this.flowQuote = null;
    this.flowTokenStart = false;
    return i;
  }

  // biome-ignore lint/complexity/noExcessiveCognitiveComplexity: flow collections nest brackets and quoted items on one character loop
  protected scanFlow(text: string, final: boolean): Step {
    for (let i = this.pos; i < text.length; i += 1) {
      const c = text.charCodeAt(i);
      if (c === LF) {
        this.endLine(i + 1);
        return CONTINUE;
      }
      if (this.flowQuote !== null) {
        const next = this.scanFlowQuote(text, i, final);
        if (typeof next !== "number") {
          return next;
        }
        i = next;
        continue;
      }
      if (this.inComment) {
        if (c === LT) {
          const step = this.scanMidLineTag(text, i, final);
          if (step !== null) {
            return step;
          }
        }
        continue;
      }
      if (
        c === HASH &&
        (i === this.lineStart || isBlank(text.charCodeAt(i - 1)))
      ) {
        this.inComment = true;
        continue;
      }
      if (c === LBRACKET || c === LBRACE) {
        this.flowDepth += 1;
        this.flowTokenStart = true;
      } else if (c === RBRACKET || c === RBRACE) {
        this.flowDepth -= 1;
        this.flowTokenStart = false;
        if (this.flowDepth === 0) {
          return this.closeConstruct(i + 1);
        }
      } else if (c === COMMA || c === COLON) {
        this.flowTokenStart = true;
      } else if (c === DQUOTE || c === SQUOTE) {
        if (this.flowTokenStart) {
          this.flowQuote = c;
        }
        this.flowTokenStart = false;
      } else if (c === LT) {
        const step = this.scanMidLineTag(text, i, final);
        if (step !== null) {
          return step;
        }
        this.flowTokenStart = false;
      } else if (!isBlank(c)) {
        this.flowTokenStart = false;
      }
    }
    this.pos = text.length;
    return this.outOfText(text, final);
  }

  protected scanPlain(text: string, final: boolean): Step {
    for (let i = this.pos; i < text.length; i += 1) {
      const c = text.charCodeAt(i);
      if (c === LF) {
        this.endLine(i + 1);
        return CONTINUE;
      }
      if (c === LT) {
        const step = this.scanMidLineTag(text, i, final);
        if (step !== null) {
          return step;
        }
      } else if (
        c === HASH &&
        (i === this.lineStart || isBlank(text.charCodeAt(i - 1)))
      ) {
        this.inComment = true;
      }
    }
    this.pos = text.length;
    return this.outOfText(text, final);
  }

  /**
   * A `<` inside a line at `at`. Returns the scan result when it decides
   * the scan (closed, or pending on more text), or null to read past it.
   */
  protected scanMidLineTag(
    text: string,
    at: number,
    final: boolean
  ): YamlBodyScan | null {
    const closeEnd = matchClosingTag(text, at, this.toolName);
    if (closeEnd === PARTIAL) {
      if (!final) {
        this.pos = at;
        return PENDING;
      }
      // The output ended inside the closing tag, right after a value whose
      // own end cannot be told apart from a cut.
      return this.endBody("unclosed", at, false);
    }
    if (closeEnd >= 0) {
      return this.resolveMidLineClose(text, at, closeEnd, final);
    }
    // A tool tag in a comment (`# see </probe> then <probe>`) is comment
    // text, like a closing tag there: a later closing tag decides. Only a
    // closing tag directly followed by a tool tag ends the call there (see
    // `resolveMidLineClose`). The open tag's own line keeps its prose rule.
    if (this.inComment && this.seenNewline) {
      return null;
    }
    if (this.ambiguousClose || !this.seenNewline) {
      // A tool tag after an ambiguous closing tag means that tag was the
      // end. On the open tag's own line (`Use <probe> like <probe>\n…`) the
      // first tag was prose and a new call starts here.
      const open = matchToolOpenTag(text, at, this.toolNames);
      if (open === PARTIAL && !final) {
        this.pos = at;
        return PENDING;
      }
      if (open === true) {
        return this.endBody("interrupted", at, false);
      }
    }
    return null;
  }

  protected resolveMidLineClose(
    text: string,
    at: number,
    closeEnd: number,
    final: boolean
  ): YamlBodyScan | null {
    const closed: YamlBodyScan = { kind: "closed", contentEnd: at, closeEnd };
    // A body written on the open tag's line ends at its first closing tag.
    if (!this.seenNewline) {
      return closed;
    }
    const p = this.skip(text, closeEnd);
    if (p >= text.length) {
      if (!final) {
        this.pos = at;
        return PENDING;
      }
      // In a comment it is ambiguous even at the end of the text.
      if (!this.inComment) {
        return closed;
      }
    }
    const code = p < text.length ? text.charCodeAt(p) : -1;
    // In a comment (`v: x  # see </probe>`) the tag may be text even at the
    // end of the line: it ends the call only if no later closing tag does.
    if (code === LF && !this.inComment) {
      return closed;
    }
    if (code === LT) {
      const open = matchToolOpenTag(text, p, this.toolNames);
      if (open === PARTIAL && !final) {
        this.pos = at;
        return PENDING;
      }
      if (open === true) {
        return closed;
      }
    }
    this.ambiguousClose ??= { contentEnd: at, closeEnd };
    return null;
  }

  protected scanSkipLine(text: string, final: boolean): Step {
    const lineEnd = text.indexOf("\n", this.pos);
    if (lineEnd === -1) {
      this.pos = text.length;
      return this.outOfText(text, final);
    }
    this.endLine(lineEnd + 1);
    return CONTINUE;
  }
}
