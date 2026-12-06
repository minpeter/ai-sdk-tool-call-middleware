import type { Step, YamlBodyScan } from "./body-scanner-base";
import {
  CONTINUE,
  MODE_DOUBLE,
  MODE_FLOW,
  MODE_LINE_START,
  MODE_PLAIN,
  MODE_SINGLE,
  MODE_SKIP_LINE,
  PENDING,
  YamlBodyScannerBase,
} from "./body-scanner-base";
import {
  COLON,
  DASH,
  DQUOTE,
  GT,
  HASH,
  isBlank,
  isChompingOrIndent,
  isSeparator,
  LBRACE,
  LBRACKET,
  LF,
  LT,
  matchClosingTag,
  matchToolOpenTag,
  PARTIAL,
  PIPE,
  SLASH,
  SQUOTE,
} from "./body-tags";

export type { YamlBodyScan } from "./body-scanner-base";

/**
 * Where a yaml-xml tool body ends, read with enough YAML context that the
 * tool's own closing tag inside a value does not end the call early. The
 * generate and stream parsers share this scanner, so the same raw text gives
 * the same calls in both modes.
 *
 * - Inside a quoted scalar (`"…"`, `'…'`), a flow collection's quoted items,
 *   and the more-indented lines of a `|`/`>` block scalar, `</toolName>` is
 *   value text.
 * - A closing tag at the start of a line ends the call, unless that line
 *   belongs to a block scalar or to an unterminated quoted or flow scalar
 *   opened at a lower indentation.
 * - In a plain value, a closing tag followed by a line break, by the end of
 *   the text, or by another tool tag ends the call. Followed by more text on
 *   its line (`v: a </probe> b`) it is ambiguous: it stays value text if a
 *   later closing tag ends the call. It ends the call when the text runs out
 *   first, or when a later line at the body's base indentation is not YAML
 *   (prose), or when a tool tag starts. A closing tag inside a comment
 *   (`# old </probe>`, `v: x  # </probe>`) is always ambiguous.
 * - A known tool's open tag at the start of a line, at the body's base
 *   indentation, starts a new call: this one ends there, unclosed. So does
 *   one inside the open tag's own line (`Use <probe> as <probe>\n…`),
 *   where the first tag was prose.
 * - The body is `complete` without its closing tag only when it ended with
 *   a line break after a one-line scalar value, outside any block, quoted
 *   or flow scalar.
 *
 * The scan is linear and resumable. The stream parser calls `scan` again as
 * its buffer grows; positions are indices into the scanned text.
 */
export class YamlBodyScanner extends YamlBodyScannerBase {
  /**
   * How far the body is known to extend: up to an ambiguous closing tag
   * while one is pending, otherwise all of the text scanned so far.
   */
  safeContentEnd(text: string): number {
    return this.ambiguousClose?.contentEnd ?? text.length;
  }

  scan(text: string, final: boolean): YamlBodyScan {
    while (true) {
      const step = this.step(text, final);
      if (step !== CONTINUE) {
        return step;
      }
    }
  }

  private step(text: string, final: boolean): Step {
    switch (this.mode) {
      case MODE_LINE_START:
        return this.scanLineStart(text, final);
      case MODE_PLAIN:
        return this.scanPlain(text, final);
      case MODE_DOUBLE:
        return this.scanDouble(text, final);
      case MODE_SINGLE:
        return this.scanSingle(text, final);
      case MODE_FLOW:
        return this.scanFlow(text, final);
      case MODE_SKIP_LINE:
        return this.scanSkipLine(text, final);
      default:
        return this.scanAfterKeyQuote(text, final);
    }
  }

  private scanLineStart(text: string, final: boolean): Step {
    const p = this.skip(text, this.pos);
    this.pos = p;
    if (p >= text.length) {
      return this.outOfText(text, final);
    }
    const code = text.charCodeAt(p);
    if (code === LF) {
      this.endLine(p + 1);
      return CONTINUE;
    }
    const indent = p - this.lineStart;
    if (this.baseIndent < 0) {
      this.baseIndent = this.seenNewline ? indent : 0;
    }

    if (this.blockIndent >= 0) {
      if (indent > this.blockIndent) {
        return this.enter(MODE_SKIP_LINE, p, "other");
      }
      this.blockIndent = -1;
    }

    if (code === LT && !this.lineStartTagChecked) {
      const tagStep = this.scanLineStartTag(text, p, indent, final);
      if (tagStep !== null) {
        return tagStep;
      }
      this.lineStartTagChecked = true;
    }

    if (this.construct !== null) {
      return this.enter(this.construct, p, "other");
    }
    return this.classifyLine(text, p, indent, final);
  }

  private scanLineStartTag(
    text: string,
    p: number,
    indent: number,
    final: boolean
  ): YamlBodyScan | null {
    if (this.construct !== null && indent > this.constructIndent) {
      return null;
    }
    const closeEnd = matchClosingTag(text, p, this.toolName);
    if (closeEnd === PARTIAL) {
      if (!final) {
        return PENDING;
      }
      // The output ended inside the closing tag.
      return this.endBody(
        "unclosed",
        p,
        this.construct === null && this.lastKind === "scalar"
      );
    }
    if (closeEnd >= 0) {
      return { kind: "closed", contentEnd: p, closeEnd };
    }
    if (indent > this.baseIndent) {
      return null;
    }
    const open = matchToolOpenTag(text, p, this.toolNames);
    if (open === PARTIAL) {
      return final ? null : PENDING;
    }
    if (!open) {
      return null;
    }
    return this.endBody(
      "interrupted",
      p,
      this.construct === null && this.lastKind === "scalar"
    );
  }

  /** Classifies a line outside any block, quoted or flow scalar. */
  // biome-ignore lint/complexity/noExcessiveCognitiveComplexity: sequence indicators, quoted keys, flow starts, block starts and plain keys are distinct YAML line shapes
  private classifyLine(
    text: string,
    contentStart: number,
    indent: number,
    final: boolean
  ): Step {
    let q = this.lineScan?.q ?? contentStart;
    let column = this.lineScan?.column ?? indent;
    let seqItem = this.lineScan?.seqItem ?? false;
    const pend = (): YamlBodyScan => {
      this.lineScan = { q, column, seqItem };
      return PENDING;
    };
    while (true) {
      q = this.skip(text, q);
      if (q >= text.length || text.charCodeAt(q) !== DASH) {
        break;
      }
      if (q + 1 >= text.length && !final) {
        return pend();
      }
      if (!isSeparator(text.charCodeAt(q + 1))) {
        break;
      }
      seqItem = true;
      column = q - this.lineStart;
      q += 1;
    }
    if (q >= text.length) {
      if (!final) {
        return pend();
      }
      return this.enter(MODE_PLAIN, q, "other");
    }
    this.lineScan = { q, column, seqItem };

    const atBase = !seqItem && indent <= this.baseIndent;
    const code = text.charCodeAt(q);
    if (code === LF) {
      this.lineKind = "other";
      this.endLine(q + 1);
      return CONTINUE;
    }
    if (code === DQUOTE || code === SQUOTE) {
      this.keyColumn = q - this.lineStart;
      this.openQuote(code, indent, q + 1, true);
      return CONTINUE;
    }
    if (code === LBRACKET || code === LBRACE) {
      if (atBase && this.ambiguousClose) {
        return { kind: "closed", ...this.ambiguousClose };
      }
      this.openFlow(indent, q + 1);
      return CONTINUE;
    }
    if (seqItem && (code === PIPE || code === GT)) {
      return this.openBlockOrPlain(text, q, column, final);
    }
    if (code === HASH) {
      return this.enter(MODE_PLAIN, q);
    }

    const keyColumn = q - this.lineStart;
    for (let i = Math.max(q, this.keyScanAt); ; i += 1) {
      if (i >= text.length) {
        if (!final) {
          this.keyScanAt = i;
          return pend();
        }
        break;
      }
      const c = text.charCodeAt(i);
      if (c === LF) {
        break;
      }
      if (c === LT) {
        if (i + 1 >= text.length && !final) {
          this.keyScanAt = i;
          return pend();
        }
        if (text.charCodeAt(i + 1) === SLASH) {
          break;
        }
      } else if (c === HASH && i > q && isBlank(text.charCodeAt(i - 1))) {
        break;
      } else if (c === COLON) {
        if (i + 1 >= text.length && !final) {
          this.keyScanAt = i;
          return pend();
        }
        if (i + 1 >= text.length || isSeparator(text.charCodeAt(i + 1))) {
          this.keyScanAt = i;
          return this.classifyValue(
            text,
            Math.max(i + 1, this.valueScanAt),
            keyColumn,
            indent,
            final
          );
        }
      }
    }

    if (atBase && this.ambiguousClose) {
      // Prose after an ambiguous closing tag: that tag ended the call.
      return { kind: "closed", ...this.ambiguousClose };
    }
    return this.enter(MODE_PLAIN, q, seqItem ? "scalar" : "other");
  }

  private classifyValue(
    text: string,
    from: number,
    keyColumn: number,
    indent: number,
    final: boolean
  ): Step {
    const v = this.skip(text, from);
    // Kept for a resumed scan; entering the value's mode clears it.
    this.valueScanAt = v;
    if (v >= text.length) {
      return final ? this.enter(MODE_PLAIN, v, "other") : PENDING;
    }
    const code = text.charCodeAt(v);
    if (code === LF || code === HASH) {
      // `key:` with nested lines (or null) below it, or a comment.
      return this.enter(MODE_PLAIN, v, "other");
    }
    if (code === DQUOTE || code === SQUOTE) {
      this.openQuote(code, indent, v + 1, false);
      return CONTINUE;
    }
    if (code === LBRACKET || code === LBRACE) {
      this.openFlow(indent, v + 1);
      return CONTINUE;
    }
    if (code === PIPE || code === GT) {
      return this.openBlockOrPlain(text, v, keyColumn, final);
    }
    return this.enter(MODE_PLAIN, v, "scalar");
  }

  /**
   * `|` or `>` at `at` starts a block scalar when the rest of the line is a
   * block header (`|`, `>-`, `|2+`, optionally a comment); otherwise it is
   * a plain value such as `>= 5`.
   */
  private openBlockOrPlain(
    text: string,
    at: number,
    parentColumn: number,
    final: boolean
  ): Step {
    let i = at + 1;
    while (
      i < text.length &&
      i < at + 3 &&
      isChompingOrIndent(text.charCodeAt(i))
    ) {
      i += 1;
    }
    const afterIndicators = i;
    i = this.skip(text, i);
    let header: boolean;
    if (i >= text.length) {
      if (!final) {
        return PENDING;
      }
      header = true;
    } else {
      const code = text.charCodeAt(i);
      header = code === LF || (code === HASH && i > afterIndicators);
    }
    if (!header) {
      return this.enter(MODE_PLAIN, at, "scalar");
    }
    this.blockIndent = parentColumn;
    return this.enter(MODE_SKIP_LINE, i, "other");
  }

  /** After a quoted scalar that opened a line: a key if a `: ` follows. */
  private scanAfterKeyQuote(text: string, final: boolean): Step {
    const p = this.skip(text, this.pos);
    if (p >= text.length) {
      return final ? this.closeConstruct(p) : PENDING;
    }
    if (text.charCodeAt(p) === COLON) {
      // Advance past pre-colon blanks once so incremental PENDING retries do
      // not clobber the post-colon blank-run cache in `classifyValue`.
      this.pos = p;
      if (p + 1 >= text.length && !final) {
        return PENDING;
      }
      if (p + 1 >= text.length || isSeparator(text.charCodeAt(p + 1))) {
        const quote = this.construct;
        this.construct = null;
        const step = this.classifyValue(
          text,
          Math.max(p + 1, this.valueScanAt),
          this.keyColumn,
          this.constructIndent,
          final
        );
        if (step === PENDING) {
          this.construct = quote;
        }
        return step;
      }
    }
    return this.closeConstruct(this.pos);
  }
}
