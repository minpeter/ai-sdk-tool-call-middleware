import { describe, expect, it } from "vitest";
import { findCloseTagRunStart } from "../../../../core/protocols/qwen3coder/stream-text-boundary";

const atEnd = (text: string, holdWhitespace = false) =>
  findCloseTagRunStart(text, text.length, {
    atBufferEnd: true,
    holdWhitespace,
  });

describe("findCloseTagRunStart", () => {
  it.each([
    ["a </tool_call>", 1],
    ["a</TOOL_CALL >\n</tool_call >", 1],
    ["a</tool_call\n\t>  ", 1],
    ["a </tool_call> b", 16],
    ["a </tool_callx>", 15],
    ["a <</tool_call>", 3],
    ["a </tool_call> </tool_ca", 1],
    ["a </tool_call  ", 1],
    // `\s` before `>` is any regex whitespace, as in TOOL_CALL_CLOSE_RE.
    ["a</tool_call\u00a0>", 1],
    ["   ", 3],
  ] as const)("finds the close-tag run in %j at %i", (text, expected) => {
    expect(atEnd(text)).toBe(expected);
  });

  it("holds a whitespace-only buffer at a segment edge", () => {
    expect(atEnd("   ", true)).toBe(0);
  });

  it("stops the run at the given end, not the buffer end", () => {
    const text = "a </tool_call>\n<function=read>";
    expect(
      findCloseTagRunStart(text, text.indexOf("<function"), {
        atBufferEnd: false,
        holdWhitespace: false,
      })
    ).toBe(1);
  });

  // A model stuck repeating `</tool_call>` used to cost a regex scan of the
  // whole prefix per tag (about 7.5s for this run); each tag is now matched
  // where it ends.
  it("walks a long run of close tags in linear time", () => {
    const text = `x${"</tool_call>\n".repeat(20_000)}`;
    const started = performance.now();
    expect(atEnd(text)).toBe(1);
    expect(performance.now() - started).toBeLessThan(1000);
  });
});
