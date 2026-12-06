import { escapeRegExp } from "../../../shared/regex";
import { xmlNameCharsEndAt } from "../../../shared/xml-name";
import { WHITESPACE_REGEX } from "../../utils/primitives/regex-constants";

function getCachedPattern(
  cache: Map<string, RegExp>,
  key: string,
  build: (escapedKey: string) => RegExp
): RegExp {
  let pattern = cache.get(key);
  if (!pattern) {
    pattern = build(escapeRegExp(key));
    cache.set(key, pattern);
  }
  pattern.lastIndex = 0;
  return pattern;
}

const propertyOpenTagCache = new Map<string, RegExp>();
const propertyCloseTagCache = new Map<string, RegExp>();

function getPropertyOpenTagPattern(name: string): RegExp {
  return getCachedPattern(
    propertyOpenTagCache,
    name,
    (escaped) => new RegExp(`<${escaped}(?:\\s[^>]*)?>`, "gi")
  );
}

function getPropertyCloseTagPattern(name: string): RegExp {
  return getCachedPattern(
    propertyCloseTagCache,
    name,
    (escaped) => new RegExp(`</\\s*${escaped}\\s*>`, "gi")
  );
}

function parseXmlTagName(rawTagBody: string): string {
  let index = 0;
  while (
    index < rawTagBody.length &&
    WHITESPACE_REGEX.test(rawTagBody[index])
  ) {
    index += 1;
  }
  return rawTagBody.slice(index, xmlNameCharsEndAt(rawTagBody, index));
}

type XmlSpecialConsumeResult =
  | { kind: "none" }
  | { kind: "incomplete" }
  | { kind: "consumed"; nextPos: number };

function consumeXmlSpecialSection(
  fragment: string,
  ltIndex: number
): XmlSpecialConsumeResult {
  if (fragment.startsWith("<!--", ltIndex)) {
    const commentEnd = fragment.indexOf("-->", ltIndex + 4);
    return commentEnd === -1
      ? { kind: "incomplete" }
      : { kind: "consumed", nextPos: commentEnd + 3 };
  }
  if (fragment.startsWith("<![CDATA[", ltIndex)) {
    const cdataEnd = fragment.indexOf("]]>", ltIndex + 9);
    return cdataEnd === -1
      ? { kind: "incomplete" }
      : { kind: "consumed", nextPos: cdataEnd + 3 };
  }
  if (fragment.startsWith("<?", ltIndex)) {
    const processingEnd = fragment.indexOf("?>", ltIndex + 2);
    return processingEnd === -1
      ? { kind: "incomplete" }
      : { kind: "consumed", nextPos: processingEnd + 2 };
  }
  if (fragment.startsWith("<!", ltIndex)) {
    const declarationEnd = fragment.indexOf(">", ltIndex + 2);
    return declarationEnd === -1
      ? { kind: "incomplete" }
      : { kind: "consumed", nextPos: declarationEnd + 1 };
  }
  return { kind: "none" };
}

type XmlTagToken =
  | { kind: "close"; name: string; nextPos: number }
  | { kind: "open"; name: string; selfClosing: boolean; nextPos: number };

function parseXmlTagToken(
  fragment: string,
  ltIndex: number
): XmlTagToken | null {
  const gtIndex = fragment.indexOf(">", ltIndex + 1);
  if (gtIndex === -1) {
    return null;
  }

  const tagBody = fragment.slice(ltIndex + 1, gtIndex).trim();
  if (tagBody.length === 0) {
    return null;
  }

  if (tagBody.startsWith("/")) {
    const closeName = parseXmlTagName(tagBody.slice(1));
    if (closeName.length === 0) {
      return null;
    }
    return { kind: "close", name: closeName, nextPos: gtIndex + 1 };
  }

  const selfClosing = tagBody.endsWith("/");
  const openBody = selfClosing ? tagBody.slice(0, -1).trimEnd() : tagBody;
  const openName = parseXmlTagName(openBody);
  if (openName.length === 0) {
    return null;
  }
  return {
    kind: "open",
    name: openName,
    selfClosing,
    nextPos: gtIndex + 1,
  };
}

export function analyzeXmlFragmentForProgress(
  fragment: string
): { topLevelTagNames: string[] } | null {
  const stack: string[] = [];
  const topLevelTagNames: string[] = [];
  let position = 0;

  while (position < fragment.length) {
    const ltIndex = fragment.indexOf("<", position);
    if (ltIndex === -1) {
      break;
    }

    const special = consumeXmlSpecialSection(fragment, ltIndex);
    if (special.kind === "incomplete") {
      return null;
    }
    if (special.kind === "consumed") {
      position = special.nextPos;
      continue;
    }

    const token = parseXmlTagToken(fragment, ltIndex);
    if (token === null) {
      return null;
    }

    if (token.kind === "close") {
      const openName = stack.pop();
      if (!openName || openName !== token.name) {
        return null;
      }
      position = token.nextPos;
      continue;
    }

    if (stack.length === 0) {
      topLevelTagNames.push(token.name);
    }
    if (!token.selfClosing) {
      stack.push(token.name);
    }
    position = token.nextPos;
  }

  if (stack.length > 0) {
    return null;
  }

  return { topLevelTagNames };
}

export function findTrailingUnclosedStringTag(options: {
  toolContent: string;
  stringPropertyNames: Set<string>;
}): string | null {
  let bestName: string | null = null;
  let bestOpenIndex = -1;

  for (const name of options.stringPropertyNames) {
    const openPattern = getPropertyOpenTagPattern(name);
    const closePattern = getPropertyCloseTagPattern(name);

    let lastOpen = -1;
    for (const match of options.toolContent.matchAll(openPattern)) {
      const { index } = match;
      if (index !== undefined) {
        lastOpen = index;
      }
    }

    if (lastOpen === -1) {
      continue;
    }

    let lastClose = -1;
    for (const match of options.toolContent.matchAll(closePattern)) {
      const { index } = match;
      if (index !== undefined) {
        lastClose = index;
      }
    }

    if (lastOpen > lastClose && lastOpen > bestOpenIndex) {
      bestOpenIndex = lastOpen;
      bestName = name;
    }
  }

  return bestName;
}

export function buildEmptyTrailingStringTagProgressContent(options: {
  tagName: string;
  toolContent: string;
}): { content: string; bodyStart: number } | null {
  const openPattern = getPropertyOpenTagPattern(options.tagName);
  let lastOpenEnd = -1;

  for (const match of options.toolContent.matchAll(openPattern)) {
    const { index } = match;
    if (index !== undefined) {
      lastOpenEnd = index + match[0].length;
    }
  }

  if (lastOpenEnd === -1) {
    return null;
  }

  return {
    content: `${options.toolContent.slice(0, lastOpenEnd)}</${options.tagName}>`,
    bodyStart: lastOpenEnd,
  };
}
