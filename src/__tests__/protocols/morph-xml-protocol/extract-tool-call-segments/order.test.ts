import { describe, expect, it } from "vitest";

import { morphXmlProtocol } from "../../../../core/protocols/morph-xml/protocol";

describe("morphXmlProtocol.extractToolCallSegments ordering", () => {
  const tools = [
    {
      type: "function",
      name: "alpha",
      description: "",
      inputSchema: { type: "object" },
    },
    {
      type: "function",
      name: "beta",
      description: "",
      inputSchema: { type: "object" },
    },
  ];

  it("returns segments ordered by their appearance in the text", () => {
    const p = morphXmlProtocol();
    const text = [
      "prefix ",
      "<beta><x>1</x></beta>",
      " mid ",
      "<alpha><y>2</y></alpha>",
      " suffix ",
      "<beta><z>3</z></beta>",
    ].join("");

    if (!p.extractToolCallSegments) {
      throw new Error("extractToolCallSegments is not defined");
    }
    const segments = p.extractToolCallSegments({ text, tools: tools as any });

    expect(segments).toEqual([
      "<beta><x>1</x></beta>",
      "<alpha><y>2</y></alpha>",
      "<beta><z>3</z></beta>",
    ]);
  });
});

describe("morphXmlProtocol.extractToolCallSegments at the end of the text", () => {
  const tools = [
    {
      type: "function" as const,
      name: "write_file",
      inputSchema: {
        type: "object",
        properties: { path: { type: "string" }, content: { type: "string" } },
      },
    },
  ];

  function segments(text: string): string[] {
    const p = morphXmlProtocol();
    if (!p.extractToolCallSegments) {
      throw new Error("extractToolCallSegments is not defined");
    }
    return p.extractToolCallSegments({ text, tools });
  }

  it("keeps the segment of a call only missing its closing tag, which parses to a call", () => {
    const call = "<write_file><path>a</path><content>x</content>";
    expect(segments(`ok ${call}`)).toEqual([call]);
    expect(
      morphXmlProtocol()
        .parseGeneratedText({ text: `ok ${call}`, tools })
        .filter((part) => part.type === "tool-call")
    ).toHaveLength(1);
  });

  it("drops the segment of a call cut inside a value, which parses to no call", () => {
    expect(segments("ok <write_file><path>a</path><content>x")).toEqual([]);
  });
});
