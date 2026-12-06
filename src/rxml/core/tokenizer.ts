/**
 * XML Tokenizer based on TXML's character-by-character parsing approach
 * with enhanced error tolerance and schema awareness
 */

import { RXMLParseError } from "../errors/types";
import { getLineColumn, parseName, parseString } from "../utils/helpers";
import { recordElementHasCdata, recordElementText } from "./element-text";
import type { ParseOptions, RXMLNode } from "./types";
import { CharCodes, DEFAULT_NO_CHILD_NODES } from "./types";

function isWhitespace(code: number): boolean {
  return (
    code === CharCodes.SPACE ||
    code === CharCodes.TAB ||
    code === CharCodes.NEWLINE ||
    code === CharCodes.CARRIAGE_RETURN
  );
}

export class XMLTokenizer {
  private pos = 0;
  private readonly xmlString: string;
  private readonly options: ParseOptions;

  constructor(xmlString: string, options: ParseOptions = {}) {
    this.xmlString = xmlString;
    this.options = {
      keepComments: false,
      keepWhitespace: false,
      noChildNodes: DEFAULT_NO_CHILD_NODES.slice(),
      textNodeName: "#text",
      throwOnDuplicateStringTags: true,
      ...options,
    };
    this.pos = options.pos || 0;
  }

  /**
   * Handle closing tag parsing
   */
  private handleClosingTag(
    tagName: string | undefined,
    children: (RXMLNode | string)[]
  ): (RXMLNode | string)[] | null {
    const closeStart = this.pos + 2;
    this.pos = this.xmlString.indexOf(">", this.pos);

    const closeTag = this.xmlString.slice(closeStart, this.pos);
    if (tagName && closeTag.trim() !== tagName) {
      const { line, column } = getLineColumn(this.xmlString, this.pos);
      throw new RXMLParseError(
        `Unexpected close tag at line ${line}, column ${column}. Expected </${tagName}>, found </${closeTag}>`,
        undefined,
        line,
        column
      );
    }

    if (this.pos !== -1) {
      this.pos += 1;
    }
    return children;
  }

  /**
   * Check if we're at end of string and should throw unclosed tag error
   */
  private checkUnclosedTag(
    tagName: string | undefined,
    consumedToEnd: boolean
  ): void {
    if (tagName && this.pos >= this.xmlString.length && !consumedToEnd) {
      const { line, column } = getLineColumn(this.xmlString, this.pos - 1);
      throw new RXMLParseError(
        `Unclosed tag at line ${line}, column ${column}. Expected closing tag </${tagName}>`,
        undefined,
        line,
        column
      );
    }
  }

  /**
   * Process special content (comments, CDATA, DOCTYPE) and track if we consumed to end
   */
  private processSpecialContent(children: (RXMLNode | string)[]): {
    consumedToEnd: boolean;
    wasCdata: boolean;
  } {
    const prevPos = this.pos;
    const wasCdata = this.handleSpecialContent(children);
    return {
      consumedToEnd:
        this.pos >= this.xmlString.length && prevPos < this.xmlString.length,
      wasCdata,
    };
  }

  /**
   * Handle text content parsing
   */
  private handleTextContent(
    children: (RXMLNode | string)[],
    prevWasCdata: boolean
  ): void {
    const text = this.parseText();
    if (this.options.keepWhitespace) {
      if (text.length > 0) {
        children.push(text);
      }
    } else {
      const nextIsCdata =
        this.xmlString.slice(this.pos + 1, this.pos + 10).toLowerCase() ===
        "<![cdata[";
      let normalized = text;
      if (!prevWasCdata) {
        normalized = normalized.trimStart();
      }
      if (!nextIsCdata) {
        normalized = normalized.trimEnd();
      }
      if (normalized.length > 0) {
        children.push(normalized);
      }
    }
    this.pos += 1;
  }

  /**
   * Handle regular element parsing
   */
  private handleRegularElement(children: (RXMLNode | string)[]): void {
    const node = this.parseNode();
    children.push(node);

    // Handle processing instructions differently
    if (node.tagName[0] === "?") {
      children.push(...node.children);
      node.children = [];
    }
  }

  /**
   * Process a single child element based on the current character
   */
  private processSingleChild(
    children: (RXMLNode | string)[],
    tagName: string | undefined,
    prevWasCdata: boolean
  ): { shouldReturn: boolean; consumedToEnd: boolean; wasCdata: boolean } {
    if (this.xmlString.charCodeAt(this.pos) !== CharCodes.OPEN_BRACKET) {
      // Text content
      this.handleTextContent(children, prevWasCdata);
      return { shouldReturn: false, consumedToEnd: false, wasCdata: false };
    }

    const nextChar = this.xmlString.charCodeAt(this.pos + 1);

    if (nextChar === CharCodes.SLASH) {
      // Closing tag
      const result = this.handleClosingTag(tagName, children);
      if (result !== null) {
        return { shouldReturn: true, consumedToEnd: false, wasCdata: false };
      }
      return { shouldReturn: false, consumedToEnd: false, wasCdata: false };
    }

    if (nextChar === CharCodes.EXCLAMATION) {
      // Comment, CDATA, or DOCTYPE
      const special = this.processSpecialContent(children);
      return {
        shouldReturn: false,
        consumedToEnd: special.consumedToEnd,
        wasCdata: special.wasCdata,
      };
    }

    // Regular element
    this.handleRegularElement(children);
    return { shouldReturn: false, consumedToEnd: false, wasCdata: false };
  }

  /**
   * Parse XML children recursively
   */
  parseChildren(tagName?: string, onCdata?: () => void): (RXMLNode | string)[] {
    const children: (RXMLNode | string)[] = [];
    let consumedToEnd = false;
    let prevWasCdata = false;

    while (this.xmlString[this.pos]) {
      const result = this.processSingleChild(children, tagName, prevWasCdata);
      if (result.wasCdata) {
        onCdata?.();
      }
      prevWasCdata = result.wasCdata;
      if (result.shouldReturn) {
        return children;
      }
      if (result.consumedToEnd) {
        consumedToEnd = true;
      }
    }

    // Check for unclosed tags
    this.checkUnclosedTag(tagName, consumedToEnd);

    return children;
  }

  /**
   * Skip whitespace characters
   */
  private skipWhitespace(): void {
    while (
      this.pos < this.xmlString.length &&
      isWhitespace(this.xmlString.charCodeAt(this.pos))
    ) {
      this.pos += 1;
    }
  }

  /**
   * Parse attribute value
   */
  private parseAttributeValue(): string | null {
    if (this.pos >= this.xmlString.length || this.xmlString[this.pos] !== "=") {
      return null;
    }

    this.pos += 1; // Skip =
    this.skipWhitespace();

    const code = this.xmlString.charCodeAt(this.pos);
    if (code === CharCodes.SINGLE_QUOTE || code === CharCodes.DOUBLE_QUOTE) {
      const { value: parsedValue, newPos: valueEnd } = parseString(
        this.xmlString,
        this.pos
      );
      this.pos = valueEnd;
      return parsedValue;
    }

    return null;
  }

  /**
   * Parse single attribute
   */
  private parseAttribute(attributes: Record<string, string | null>): void {
    const { name: attrName, newPos: nameEnd } = parseName(
      this.xmlString,
      this.pos
    );
    this.pos = nameEnd;
    this.skipWhitespace();

    const value = this.parseAttributeValue();
    attributes[attrName] = value;
  }

  /**
   * Parse all attributes
   */
  private parseAttributes(): Record<string, string | null> {
    const attributes: Record<string, string | null> = {};

    while (
      this.xmlString.charCodeAt(this.pos) !== CharCodes.CLOSE_BRACKET &&
      this.xmlString[this.pos]
    ) {
      const c = this.xmlString.charCodeAt(this.pos);

      if (isWhitespace(c)) {
        this.pos += 1;
        continue;
      }

      if ((c > 64 && c < 91) || (c > 96 && c < 123)) {
        this.parseAttribute(attributes);
      } else {
        this.pos += 1;
      }
    }

    return attributes;
  }

  /**
   * Parse special tag content (script, style)
   */
  private parseSpecialTagContent(
    _tagName: string,
    closingTag: string
  ): (RXMLNode | string)[] {
    const start = this.pos + 1;
    this.pos = this.xmlString.indexOf(closingTag, this.pos);

    if (this.pos === -1) {
      const children = [this.xmlString.slice(start)];
      this.pos = this.xmlString.length;
      return children;
    }

    const children = [this.xmlString.slice(start, this.pos)];
    this.pos += closingTag.length;
    return children;
  }

  /**
   * Parse node children based on tag type
   */
  private parseNodeChildren(
    tagName: string,
    isSelfClosing: boolean,
    onCdata?: () => void
  ): (RXMLNode | string)[] {
    if (isSelfClosing) {
      this.pos += 1;
      return [];
    }

    if (tagName === "script") {
      return this.parseSpecialTagContent(tagName, "</script>");
    }

    if (tagName === "style") {
      return this.parseSpecialTagContent(tagName, "</style>");
    }

    if (this.options.noChildNodes?.indexOf(tagName) === -1) {
      this.pos += 1;
      return this.parseChildren(tagName, onCdata);
    }

    // Tag is in noChildNodes
    this.pos += 1;
    if ((DEFAULT_NO_CHILD_NODES as readonly string[]).includes(tagName)) {
      return [];
    }

    // Custom noChildNodes tags might have closing tags to skip
    const closingTag = `</${tagName}>`;
    const closingPos = this.xmlString.indexOf(closingTag, this.pos);
    if (closingPos !== -1) {
      this.pos = closingPos + closingTag.length;
    }

    return [];
  }

  /**
   * Parse a single XML node
   */
  parseNode(): RXMLNode {
    this.pos += 1; // Skip opening <

    const { name: tagName, newPos } = parseName(this.xmlString, this.pos);
    this.pos = newPos;

    const attributes = this.parseAttributes();

    // Check for self-closing tag or processing instruction
    const isSelfClosing =
      this.xmlString.charCodeAt(this.pos - 1) === CharCodes.SLASH ||
      (tagName[0] === "?" &&
        this.xmlString.charCodeAt(this.pos - 1) === CharCodes.QUESTION);

    const contentStart = this.pos + 1;
    let sawCdata = false;
    const children = this.parseNodeChildren(tagName, isSelfClosing, () => {
      sawCdata = true;
    });
    const node: RXMLNode = { tagName, attributes, children };
    if (sawCdata) {
      recordElementHasCdata(node);
    }
    if (
      !isSelfClosing &&
      children.length === 1 &&
      typeof children[0] === "string" &&
      this.contentIsOneTextRun(contentStart)
    ) {
      recordElementText(node, children[0], this.options.literalLtMarker);
    }
    return node;
  }

  /**
   * Whether the content starting at `contentStart` is a single run of text up
   * to a closing tag: no CDATA section, comment or other markup before it.
   */
  private contentIsOneTextRun(contentStart: number): boolean {
    const lt = this.xmlString.indexOf("<", contentStart);
    return lt !== -1 && this.xmlString.charCodeAt(lt + 1) === CharCodes.SLASH;
  }

  /**
   * Parse text content until next tag
   */
  private parseText(): string {
    const start = this.pos;
    this.pos = this.xmlString.indexOf("<", this.pos) - 1;
    if (this.pos === -2) {
      this.pos = this.xmlString.length;
    }
    return this.xmlString.slice(start, this.pos + 1);
  }

  /**
   * Handle comments, CDATA, and DOCTYPE declarations
   */
  private handleSpecialContent(children: (RXMLNode | string)[]): boolean {
    if (this.xmlString.charCodeAt(this.pos + 2) === CharCodes.MINUS) {
      // Comment
      this.handleComment(children);
      return false;
    }
    if (
      this.xmlString.charCodeAt(this.pos + 2) ===
        CharCodes.OPEN_CORNER_BRACKET &&
      this.xmlString.charCodeAt(this.pos + 8) ===
        CharCodes.OPEN_CORNER_BRACKET &&
      this.xmlString.slice(this.pos + 3, this.pos + 8).toLowerCase() === "cdata"
    ) {
      // CDATA
      this.handleCData(children);
      return true;
    }
    // DOCTYPE or other declaration
    this.handleDoctype(children);
    return false;
  }

  /**
   * Handle XML comments
   */
  private handleComment(children: (RXMLNode | string)[]): void {
    const startCommentPos = this.pos;

    // Find comment end
    while (
      this.pos !== -1 &&
      !(
        this.xmlString.charCodeAt(this.pos) === CharCodes.CLOSE_BRACKET &&
        this.xmlString.charCodeAt(this.pos - 1) === CharCodes.MINUS &&
        this.xmlString.charCodeAt(this.pos - 2) === CharCodes.MINUS
      )
    ) {
      this.pos = this.xmlString.indexOf(">", this.pos + 1);
    }

    if (this.pos === -1) {
      this.pos = this.xmlString.length;
    }

    if (this.options.keepComments) {
      children.push(this.xmlString.slice(startCommentPos, this.pos + 1));
    }

    this.pos += 1;
  }

  /**
   * Handle CDATA sections
   */
  private handleCData(children: (RXMLNode | string)[]): void {
    const cdataEndIndex = this.xmlString.indexOf("]]>", this.pos);
    if (cdataEndIndex === -1) {
      // Unclosed CDATA - consume everything to the end
      children.push(this.xmlString.slice(this.pos + 9));
      this.pos = this.xmlString.length;
    } else {
      children.push(this.xmlString.slice(this.pos + 9, cdataEndIndex));
      this.pos = cdataEndIndex + 3;
    }
  }

  /**
   * Handle DOCTYPE declarations
   */
  private handleDoctype(children: (RXMLNode | string)[]): void {
    const startDoctype = this.pos + 1;
    this.pos += 2;
    let encapsulated = false;

    while (
      (this.xmlString.charCodeAt(this.pos) !== CharCodes.CLOSE_BRACKET ||
        encapsulated) &&
      this.xmlString[this.pos]
    ) {
      if (
        this.xmlString.charCodeAt(this.pos) === CharCodes.OPEN_CORNER_BRACKET
      ) {
        encapsulated = true;
      } else if (
        encapsulated &&
        this.xmlString.charCodeAt(this.pos) === CharCodes.CLOSE_CORNER_BRACKET
      ) {
        encapsulated = false;
      }
      this.pos += 1;
    }

    children.push(this.xmlString.slice(startDoctype, this.pos));
    this.pos += 1;
  }

  /**
   * Get current position
   */
  getPosition(): number {
    return this.pos;
  }

  /**
   * Set position
   */
  setPosition(pos: number): void {
    this.pos = pos;
  }
}
