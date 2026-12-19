import { describe, expect, it } from "vitest";
import {
  consumeMarkdownCodeText,
  createMarkdownCodeContext,
  flushMarkdownCodeContext,
  markdownCodeContextSuppressesToolCall,
} from "../../../core/utils/streaming/markdown-code-context";

describe("markdown-code-context", () => {
  it("does not mutate context when queried mid-backtick-run", () => {
    const streamed = createMarkdownCodeContext();
    consumeMarkdownCodeText(streamed, "`");
    // Querying mid-run must not commit the first backtick as a 1-backtick span
    expect(markdownCodeContextSuppressesToolCall(streamed)).toBe(true);
    consumeMarkdownCodeText(streamed, "`code``");

    const whole = createMarkdownCodeContext();
    consumeMarkdownCodeText(whole, "``code``");

    expect(markdownCodeContextSuppressesToolCall(streamed)).toBe(
      markdownCodeContextSuppressesToolCall(whole)
    );
    expect(markdownCodeContextSuppressesToolCall(streamed)).toBe(false);
    expect(streamed).toEqual(whole);
  });

  it("preserves chunk-boundary invariance across arbitrary fence queries", () => {
    const streamed = createMarkdownCodeContext();
    consumeMarkdownCodeText(streamed, "``");
    expect(markdownCodeContextSuppressesToolCall(streamed)).toBe(true);
    consumeMarkdownCodeText(streamed, "`\nconst x = 1;\n");

    const whole = createMarkdownCodeContext();
    consumeMarkdownCodeText(whole, "```\nconst x = 1;\n");

    expect(markdownCodeContextSuppressesToolCall(streamed)).toBe(true);
    expect(markdownCodeContextSuppressesToolCall(whole)).toBe(true);
    expect(streamed.delimiterLength).toBe(3);
    expect(whole.delimiterLength).toBe(3);
  });

  it("commits trailing closing fence backticks when flushMarkdownCodeContext is called", () => {
    const context = createMarkdownCodeContext();
    consumeMarkdownCodeText(context, "```\ncode\n```");
    expect(context.delimiterLength).toBe(3);
    expect(context.pendingBackticks).toBe(3);

    flushMarkdownCodeContext(context);
    expect(context.delimiterLength).toBe(0);
    expect(context.pendingBackticks).toBe(0);
  });
});
