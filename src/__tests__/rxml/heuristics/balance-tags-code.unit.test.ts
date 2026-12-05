import { describe, expect, it } from "vitest";
import { balanceTags } from "../../../rxml/heuristics/xml-defaults";
import { parse } from "../../../rxml/parse";

/**
 * The tag balancer closes elements a model left open. It must read code in
 * values as text: `<` followed by whitespace, a digit or another non-name
 * character starts no element, so the repair never appends closing tags the
 * model never wrote (live: `</lines.length></p></text.length></3>`).
 */

const code =
  'function f(lines) {\n  let i = 0;\n  while (i < lines.length) i++;\n  return "<p>" + i + "</p>" + (i <3 ? "x" : "y");\n}\nmodule.exports = { f };\n';

describe("balanceTags with code in values", () => {
  it("closes only the element the model left open", () => {
    const xml = `<path>src/f.js</path>\n<content>${code}`;
    expect(balanceTags(xml)).toBe(`${xml}</content>`);
  });

  it("keeps the live tail as text", () => {
    const xml = `<content>${code}<|close|>argument>\n`;
    expect(balanceTags(xml)).toBe(`${xml}</content>`);
  });

  it.each([
    "a < b",
    "i <3",
    "x <|close|> y",
    "Array<T, U",
    "a <-> b",
    "1 </ 2",
    "s = '</' + t",
  ])("treats %j as text", (text) => {
    expect(balanceTags(`<v>${text}`)).toBe(`<v>${text}</v>`);
  });

  it("still balances real elements and index tags", () => {
    expect(balanceTags("<a><b>x</a>")).toBe("<a><b>x</b></a>");
    expect(balanceTags("<list><0>x</0><1>y")).toBe(
      "<list><0>x</0><1>y</1></list>"
    );
  });

  it("parses an unclosed value without invented closing tags", () => {
    const parsed = parse(
      `<path>src/f.js</path>\n<content>${code}`,
      {
        type: "object",
        properties: { path: { type: "string" }, content: { type: "string" } },
      },
      { repair: true }
    );
    expect(parsed.content).toBe(code);
  });
});
