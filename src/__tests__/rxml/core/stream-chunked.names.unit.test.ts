import { Readable } from "node:stream";
import { describe, expect, it } from "vitest";

import { processXMLStream } from "../../../rxml/core/stream";

/** 3-code-point chunks: real token streams never split a surrogate pair. */
function codePointChunks(text: string): Readable {
  const points = Array.from(text);
  const chunks: string[] = [];
  for (let i = 0; i < points.length; i += 3) {
    chunks.push(points.slice(i, i + 3).join(""));
  }
  return Readable.from(chunks);
}

describe("RXML chunked streaming with non-ASCII and dotted names", () => {
  it("emits elements named with `.` or letters outside ASCII", async () => {
    const xml =
      "<도시>서울</도시><user.id>u-42</user.id><𐐀>x</𐐀><café>1</café>";
    const elements: Array<{ tagName: string; children: unknown[] }> = [];
    for await (const element of processXMLStream(codePointChunks(xml))) {
      if (typeof element === "object") {
        elements.push(element);
      }
    }
    expect(elements.map((e) => [e.tagName, e.children])).toEqual([
      ["도시", ["서울"]],
      ["user.id", ["u-42"]],
      ["𐐀", ["x"]],
      ["café", ["1"]],
    ]);
  });

  it.each([
    ["<a><ab>x</ab></a>", "a"],
    ["<도><도시>x</도시></도>", "도"],
  ])("closes %s at its own tag, not a longer name's", async (xml, outer) => {
    const names: string[] = [];
    for await (const element of processXMLStream(codePointChunks(xml))) {
      if (typeof element === "object") {
        names.push(element.tagName);
      }
    }
    expect(names[0]).toBe(outer);
  });
});
