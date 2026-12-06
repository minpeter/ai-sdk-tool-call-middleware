import type { LanguageModelV4FunctionTool } from "@ai-sdk/provider";
import { describe, expect, it, vi } from "vitest";
import {
  createForeignBlockFinder,
  findForeignBlockHoldStart,
  findForeignToolCallOpenStart,
} from "../../../../core/protocols/yaml-xml/foreign-recovery";
import { yamlXmlProtocol } from "../../../../core/protocols/yaml-xml/protocol";
import { WHITESPACE_REGEX } from "../../../../core/utils/primitives/regex-constants";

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

/**
 * Characters examined by `indexOf` on strings of `length`, plus blank
 * tests, counted instead of timed so a loaded runner cannot make the test
 * flaky.
 */
function countScanWork(length: number, run: () => void): number {
  const { indexOf } = String.prototype;
  const { test } = RegExp.prototype;
  let examined = 0;
  const indexSpy = vi
    .spyOn(String.prototype, "indexOf")
    .mockImplementation(function (this: string, search, from) {
      const at = indexOf.call(this, search, from);
      if (this.length === length) {
        examined += (at === -1 ? this.length : at) - (from ?? 0);
      }
      return at;
    });
  const testSpy = vi
    .spyOn(RegExp.prototype, "test")
    .mockImplementation(function (this: RegExp, value) {
      if (this === WHITESPACE_REGEX) {
        examined += 1;
      }
      return test.call(this, value);
    });
  try {
    run();
  } finally {
    indexSpy.mockRestore();
    testSpy.mockRestore();
  }
  return examined;
}

describe("yaml-xml foreign block search", () => {
  // Many `<tool_call` markers share one `>`, followed by blanks and text
  // that is not JSON: no marker opens a foreign block, and each rejected
  // marker used to search to the shared `>` and past the blanks again.
  const markers = "<tool_call ".repeat(2000);
  const shared = `${markers}>${" ".repeat(2000)}not json`;

  it("finds no hold over markers sharing one tag end, in linear work", () => {
    const text = `${shared} <probe>`;
    let found: number | null = 0;
    const work = countScanWork(text.length, () => {
      found = createForeignBlockFinder(text).holdStartBetween(
        0,
        text.length - "<probe>".length
      );
    });
    expect(found).toBeNull();
    expect(work).toBeLessThan(text.length * 4);
  });

  it("keeps the stream's hold search linear over the same markers", () => {
    let found: number | null = 0;
    const work = countScanWork(shared.length, () => {
      found = findForeignBlockHoldStart(shared);
    });
    expect(found).toBeNull();
    expect(work).toBeLessThan(shared.length * 4);
  });

  it("still holds at the first marker whose shared tag end opens JSON", () => {
    const text = `a <tool_call <tool_call x>{"name": "probe"`;
    expect(findForeignBlockHoldStart(text)).toBe(2);
    expect(
      createForeignBlockFinder(text).holdStartBetween(0, text.length)
    ).toBe(2);
    // A marker that is a longer name is skipped; the next one holds.
    const longer = "<tool_calls <tool_call>{";
    expect(findForeignBlockHoldStart(longer)).toBe(12);
    expect(
      createForeignBlockFinder(longer).holdStartBetween(0, longer.length)
    ).toBe(12);
  });

  it("reuses the rejected delimiter across consecutive holdStartBetween slices", () => {
    const text = `${markers} >${" ".repeat(500)}not json`;
    const finder = createForeignBlockFinder(text);
    const work = countScanWork(text.length, () => {
      for (let pos = 0; pos < markers.length; pos += 110) {
        expect(finder.holdStartBetween(pos, pos + 110)).toBeNull();
      }
    });
    expect(work).toBeLessThan(text.length * 4);
  });

  it("parses a call after the markers", () => {
    const tools: LanguageModelV4FunctionTool[] = [
      {
        type: "function",
        name: "probe",
        inputSchema: { type: "object", properties: { v: { type: "string" } } },
      },
    ];
    const text = `${shared}\n<probe>\nv: 1\n</probe>`;
    const calls = yamlXmlProtocol()
      .parseGeneratedText({ text, tools, options: {} })
      .filter((part) => part.type === "tool-call");
    expect(calls).toHaveLength(1);
  });
});
