import { describe, expect, it } from "vitest";
import { findForeignToolCallOpenStart } from "../../../../core/protocols/yaml-xml/foreign-recovery";

describe("yaml-xml foreign <tool_call> marker", () => {
  it.each([
    ["<tool_call>", 0],
    ["text <tool_call >", 5],
    ["<tool_calls>", -1],
    ["<tool_call.x>", -1],
    ["<tool_callé>", -1],
    ["<tool_call𐐀>", -1], // astral letter: one code point, two UTF-16 units
    ["<tool_calls><tool_call>", 12],
  ])("finds the marker in %s at %i", (text, start) => {
    expect(findForeignToolCallOpenStart(text)).toBe(start);
  });
});
