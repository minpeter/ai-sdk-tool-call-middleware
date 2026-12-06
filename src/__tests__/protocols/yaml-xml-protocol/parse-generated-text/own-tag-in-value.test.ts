import type { LanguageModelV4FunctionTool } from "@ai-sdk/provider";
import { convertReadableStreamToArray } from "@ai-sdk/provider-utils/test";
import { describe, expect, it, vi } from "vitest";
import { YamlBodyScanner } from "../../../../core/protocols/yaml-xml/body-scanner";
import { yamlXmlProtocol } from "../../../../core/protocols/yaml-xml/protocol";
import {
  createChunkedStream,
  pipeWithTransformer,
} from "../../../test-helpers";

const tools: LanguageModelV4FunctionTool[] = [
  {
    type: "function",
    name: "probe",
    inputSchema: {
      type: "object",
      properties: { v: { type: "string" }, after: { type: "string" } },
      required: ["v"],
    },
  },
  {
    type: "function",
    name: "other",
    inputSchema: { type: "object", properties: { x: { type: "string" } } },
  },
  {
    type: "function",
    name: "free",
    inputSchema: { type: "object", additionalProperties: true },
  },
];

interface Parsed {
  calls: { toolName: string; input: unknown }[];
  text: string;
}

function generate(text: string): Parsed {
  const out = yamlXmlProtocol().parseGeneratedText({
    text,
    tools,
    options: {},
  });
  return {
    calls: out
      .filter((part) => part.type === "tool-call")
      .map((part) => ({
        toolName: (part as { toolName: string }).toolName,
        input: JSON.parse((part as { input: string }).input),
      })),
    text: out
      .filter((part) => part.type === "text")
      .map((part) => (part as { text: string }).text)
      .join(""),
  };
}

async function stream(text: string, chunks?: string[]): Promise<Parsed> {
  const out = await convertReadableStreamToArray(
    pipeWithTransformer(
      createChunkedStream(chunks ?? text),
      yamlXmlProtocol().createStreamParser({ tools, options: {} })
    )
  );
  return {
    calls: out
      .filter((part) => part.type === "tool-call")
      .map((part) => ({
        toolName: (part as { toolName: string }).toolName,
        input: JSON.parse((part as { input: string }).input),
      })),
    text: out
      .filter((part) => part.type === "text-delta")
      .map((part) => (part as { delta: string }).delta)
      .join(""),
  };
}

/**
 * Same calls and same visible text in both modes. Generate drops text parts
 * that are only whitespace, so whitespace-only text between calls is passed
 * separately as `generatedText`.
 */
async function expectBothModes(
  text: string,
  calls: Parsed["calls"],
  visibleText = "",
  generatedText = visibleText
) {
  const generated = generate(text);
  expect(generated.calls).toEqual(calls);
  expect(generated.text).toBe(generatedText);
  // One character at a time, and in a single chunk.
  for (const chunks of [undefined, [text]]) {
    const streamed = await stream(text, chunks);
    expect(streamed.calls).toEqual(calls);
    expect(streamed.text).toBe(visibleText);
  }
}

const probe = (input: Record<string, unknown>) => ({
  toolName: "probe",
  input,
});

describe("yaml-xml: the tool's own tags inside values", () => {
  it("keeps a closing tag inside a plain value when the call closes later", async () => {
    await expectBothModes("<probe>\nv: a </probe> b\nafter: kept\n</probe>", [
      probe({ v: "a </probe> b", after: "kept" }),
    ]);
  });

  it("keeps a closing tag inside double- and single-quoted values", async () => {
    await expectBothModes('<probe>\nv: "a </probe> b"\nafter: kept\n</probe>', [
      probe({ v: "a </probe> b", after: "kept" }),
    ]);
    await expectBothModes("<probe>\nv: 'a </probe> b'\nafter: kept\n</probe>", [
      probe({ v: "a </probe> b", after: "kept" }),
    ]);
    await expectBothModes(
      '<probe>\nv: "line one\n  </probe>\n  line two"\nafter: kept\n</probe>',
      [probe({ v: "line one </probe> line two", after: "kept" })]
    );
  });

  it("keeps a closing tag on a more-indented line of a block scalar", async () => {
    await expectBothModes(
      "<probe>\nv: |-\n  x\n  </probe>\n  y\nafter: kept\n</probe>",
      [probe({ v: "x\n</probe>\ny", after: "kept" })]
    );
    await expectBothModes(
      "<probe>\nv: >\n  folded\n  </probe> here\nafter: kept\n</probe>",
      [probe({ v: "folded </probe> here\n", after: "kept" })]
    );
  });

  it("keeps a closing tag inside a quoted item of a flow collection", async () => {
    await expectBothModes(
      '<free>\nv: [a, \'</free>\', {"y": "</free> z"}]\nafter: kept\n</free>',
      [
        {
          toolName: "free",
          input: { v: ["a", "</free>", { y: "</free> z" }], after: "kept" },
        },
      ]
    );
  });

  it("keeps an opening tag as a value in both modes", async () => {
    await expectBothModes("<probe>\nv: <probe>\nafter: kept\n</probe>", [
      probe({ v: "<probe>", after: "kept" }),
    ]);
    await expectBothModes("<probe>\nv: |\n  <probe>\n  <other>\n</probe>", [
      probe({ v: "<probe>\n<other>\n" }),
    ]);
  });

  it("still ends the call at a closing tag followed by prose or a line break", async () => {
    await expectBothModes(
      "<probe>\nv: Seoul</probe> I'll check it.",
      [probe({ v: "Seoul" })],
      " I'll check it."
    );
    await expectBothModes(
      "<probe>\nv: Seoul</probe> and then\nsome prose.\n",
      [probe({ v: "Seoul" })],
      " and then\nsome prose.\n"
    );
    await expectBothModes(
      "<probe>\nv: a</probe> <probe>\nv: b</probe>\n<probe>v: c</probe>",
      [probe({ v: "a" }), probe({ v: "b" }), probe({ v: "c" })],
      " \n",
      ""
    );
  });

  it("keeps a closing tag inside a comment when the call closes later", async () => {
    await expectBothModes("<probe>\n# old: </probe>\nv: x\n</probe>", [
      probe({ v: "x" }),
    ]);
    await expectBothModes("<probe>\n  # </probe>\nv: x\n</probe>", [
      probe({ v: "x" }),
    ]);
    await expectBothModes(
      "<probe>\nv: x # see </probe>\nafter: kept\n</probe>",
      [probe({ v: "x", after: "kept" })]
    );
    await expectBothModes('<probe>\nv: "q" # </probe>\nafter: kept\n</probe>', [
      probe({ v: "q", after: "kept" }),
    ]);
    // Not a comment: `#` must follow a blank.
    await expectBothModes(
      "<probe>\nv: a#</probe>\nafter: y\n</probe>",
      [probe({ v: "a#" })],
      "\nafter: y\n</probe>"
    );
  });

  it("keeps a tool tag later on a comment line as comment text", async () => {
    // The tool tag after the comment's closing tag does not confirm it; the
    // later closing tag ends the call.
    await expectBothModes(
      "<probe>\nv: x # see </probe> then <probe>\nafter: kept\n</probe>",
      [probe({ v: "x", after: "kept" })]
    );
    await expectBothModes(
      "<probe>\nv: x # use <other> or </probe> and <probe> here\nafter: kept\n</probe>",
      [probe({ v: "x", after: "kept" })]
    );
    // Also after a closing tag left ambiguous on an earlier line.
    await expectBothModes(
      "<probe>\nv: a </probe> b\n# see <probe>\nafter: kept\n</probe>",
      [probe({ v: "a </probe> b", after: "kept" })]
    );
  });

  it("ends the call at a closing tag in a comment that a tool tag directly follows", async () => {
    await expectBothModes(
      "<probe>\nv: x # done</probe><probe>\nv: y\n</probe>",
      [probe({ v: "x" }), probe({ v: "y" })]
    );
    await expectBothModes(
      "<probe>\nv: x # done </probe> <other>\nx: z\n</other>",
      [probe({ v: "x" }), { toolName: "other", input: { x: "z" } }],
      " ",
      ""
    );
  });

  it("ends the call at a closing tag in a comment when nothing later does", async () => {
    await expectBothModes("<probe>\nv: x # done </probe>", [probe({ v: "x" })]);
    await expectBothModes(
      "<probe>\nv: x # done </probe>\nSome prose after.",
      [probe({ v: "x" })],
      "\nSome prose after."
    );
  });

  it("ends the call at a closing tag at the start of a line", async () => {
    await expectBothModes(
      "<probe>\nv: x\n</probe>\n<other>\nx: y\n</other>",
      [probe({ v: "x" }), { toolName: "other", input: { x: "y" } }],
      "\n",
      ""
    );
  });
});

describe("yaml-xml: one tag grammar inside a body and outside", () => {
  it("does not take a self-closing tag with a line break or a long gap as a call anywhere", async () => {
    for (const tag of ["<other\n/>", `<other${" ".repeat(20)}/>`]) {
      await expectBothModes(tag, [], tag, tag);
      // Inside a call's body it is not a call either, so it does not end
      // the body; the call is cut at the end of the output.
      await expectBothModes(
        `<probe>\nv: 1\n${tag}\n`,
        [],
        "",
        `<probe>\nv: 1\n${tag}\n`
      );
    }
  });

  it("takes the same self-closing tag as a call in a body and outside", async () => {
    for (const tag of ["<other/>", "<other  />", "< other />"]) {
      await expectBothModes(tag, [{ toolName: "other", input: {} }]);
      await expectBothModes(
        `<probe>\nv: 1\n${tag}\n`,
        [probe({ v: "1" }), { toolName: "other", input: {} }],
        "\n",
        ""
      );
    }
  });
});

describe("YamlBodyScanner", () => {
  const names = new Set(["probe", "other"]);

  function scanInChunks(body: string, size: number) {
    const scanner = new YamlBodyScanner("probe", names);
    for (let end = size; end < body.length; end += size) {
      const result = scanner.scan(body.slice(0, end), false);
      if (result.kind !== "pending") {
        return result;
      }
    }
    return scanner.scan(body, true);
  }

  it("gives the same answer in chunks as in one final scan", () => {
    const bodies = [
      "\nv: a </probe> b\nafter: kept\n</probe>",
      '\nv: "a </probe> b"\n</probe>',
      "\nv: |-\n  x\n  </probe>\n</probe>",
      "\nv: a </probe> b\nprose line\n",
      "\nv: x</probe>\n",
      "\n\"k\": 'it''s </probe>'\n</probe> tail",
      "\nv: [a, '</probe>', {b: \"</probe>\"}]\n</probe>",
      "\nv: x\n<other>\nx: y\n</other>",
      "\n# old </probe>\nv: x\n</probe>",
      "\nv: x # </probe>\n",
      "\nv: x # </probe>\nprose line\n",
      "\nv: x # see </probe> then <probe>\nafter: kept\n</probe>",
      "\nv: x # done</probe><probe>\nv: y\n</probe>",
      "\nv: x # done </probe>   <other>\n",
      "\nv: x # done </probe>   ",
    ];
    for (const body of bodies) {
      const full = new YamlBodyScanner("probe", names).scan(body, true);
      for (const size of [1, 2, 3, 5]) {
        expect(scanInChunks(body, size)).toEqual(full);
      }
    }
  });

  it("stays linear when fed one character at a time", () => {
    const blanks = " ".repeat(3000);
    const body = [
      "",
      `v: ${"a </probe> b ".repeat(400)}`,
      `${"- ".repeat(2000)}x`,
      `"${"<".repeat(4000)}"`,
      `k:${blanks}x`,
      `k: |${blanks}`,
      "  block",
      `w: a </probe>${blanks}b`,
      `<${"a".repeat(3000)}`,
      `# ${"</probe> ".repeat(400)}`,
      `- ${"x".repeat(3000)}`,
      "</probe>",
    ].join("\n");
    const { charCodeAt } = String.prototype;
    let reads = 0;
    const spy = vi
      .spyOn(String.prototype, "charCodeAt")
      .mockImplementation(function (this: string, index) {
        reads += 1;
        return charCodeAt.call(this, index);
      });
    let result: ReturnType<YamlBodyScanner["scan"]>;
    try {
      result = scanInChunks(body, 1);
    } finally {
      spy.mockRestore();
    }
    expect(result.kind).toBe("closed");
    expect(reads).toBeLessThan(body.length * 12);
  });

  it("stays linear over tool tags in comments, one character at a time", () => {
    const blanks = " ".repeat(3000);
    const body = [
      "",
      `# ${"</probe> x <probe> ".repeat(400)}`,
      `# </probe>${blanks}x`,
      "v: 1",
      "</probe>",
    ].join("\n");
    const { charCodeAt } = String.prototype;
    let reads = 0;
    const spy = vi
      .spyOn(String.prototype, "charCodeAt")
      .mockImplementation(function (this: string, index) {
        reads += 1;
        return charCodeAt.call(this, index);
      });
    let result: ReturnType<YamlBodyScanner["scan"]>;
    try {
      result = scanInChunks(body, 1);
    } finally {
      spy.mockRestore();
    }
    // The comment's tags are text: the call ends at the last line.
    expect(result).toEqual({
      kind: "closed",
      contentEnd: body.length - "</probe>".length,
      closeEnd: body.length,
    });
    expect(reads).toBeLessThan(body.length * 12);
  });

  it("ignores closing tags and brackets inside YAML comments within flow collections", () => {
    const text = [
      "<probe>",
      "items: [",
      "  1, # note </probe> ]",
      "  2",
      "]",
      "</probe>",
    ].join("\n");
    const flowTools: LanguageModelV4FunctionTool[] = [
      {
        type: "function",
        name: "probe",
        inputSchema: {
          type: "object",
          properties: { items: { type: "array", items: { type: "number" } } },
        },
      },
    ];
    const gen = yamlXmlProtocol().parseGeneratedText({
      text,
      tools: flowTools,
      options: {},
    });
    expect(gen).toEqual([
      expect.objectContaining({
        type: "tool-call",
        toolName: "probe",
        input: JSON.stringify({ items: [1, 2] }),
      }),
    ]);
    const scanner = new YamlBodyScanner("probe", new Set(["probe"]));
    const body = text.slice("<probe>".length);
    let result: ReturnType<YamlBodyScanner["scan"]> = { kind: "pending" };
    for (let end = 1; end <= body.length; end += 1) {
      result = scanner.scan(body.slice(0, end), end === body.length);
      if (result.kind !== "pending") {
        break;
      }
    }
    expect(result).toEqual({
      kind: "closed",
      contentEnd: body.length - "</probe>".length,
      closeEnd: body.length,
    });
  });

  it("stays linear when streaming spaces after a quoted key with pre-colon whitespace", () => {
    const body = `\n"a" :${" ".repeat(4000)}1\n</probe>`;
    const { charCodeAt } = String.prototype;
    let reads = 0;
    const spy = vi
      .spyOn(String.prototype, "charCodeAt")
      .mockImplementation(function (this: string, index) {
        reads += 1;
        return charCodeAt.call(this, index);
      });
    let result: ReturnType<YamlBodyScanner["scan"]>;
    try {
      result = scanInChunks(body, 10);
    } finally {
      spy.mockRestore();
    }
    expect(result).toEqual({
      kind: "closed",
      contentEnd: body.length - "</probe>".length,
      closeEnd: body.length,
    });
    expect(reads).toBeLessThan(body.length * 12);
  });

  it("stays linear when streaming blanks before and after block indicator on a quoted key", () => {
    const body = `\n"k":${" ".repeat(2000)}|${" ".repeat(2000)}\n  hi\n</probe>`;
    const { charCodeAt } = String.prototype;
    let reads = 0;
    const spy = vi
      .spyOn(String.prototype, "charCodeAt")
      .mockImplementation(function (this: string, index) {
        reads += 1;
        return charCodeAt.call(this, index);
      });
    let result: ReturnType<YamlBodyScanner["scan"]>;
    try {
      result = scanInChunks(body, 1);
    } finally {
      spy.mockRestore();
    }
    expect(result).toEqual({
      kind: "closed",
      contentEnd: body.length - "</probe>".length,
      closeEnd: body.length,
    });
    expect(reads).toBeLessThan(body.length * 16);
  });

  it("salvages non-ASCII, astral Unicode, and colon-containing XML names in malformed YAML", () => {
    const unicodeTools: LanguageModelV4FunctionTool[] = [
      {
        type: "function",
        name: "unicode_tool",
        inputSchema: {
          type: "object",
          properties: {
            도구: { type: "string" },
            𐐀: { type: "string" },
            "ns:key": { type: "string" },
          },
        },
      },
    ];
    const xmlChildren =
      "<unicode_tool>\n<도구>한글</도구>\n<𐐀>astral</𐐀>\n<ns:key>colon</ns:key>\n</unicode_tool>";
    const xmlOut = yamlXmlProtocol().parseGeneratedText({
      text: xmlChildren,
      tools: unicodeTools,
    });
    expect(
      xmlOut
        .filter((part) => part.type === "tool-call")
        .map((part) => ({
          toolName: part.toolName,
          input: JSON.parse(part.input),
        }))
    ).toEqual([
      {
        toolName: "unicode_tool",
        input: { 도구: "한글", 𐐀: "astral", "ns:key": "colon" },
      },
    ]);

    const unindentedBlock =
      "<unicode_tool>\n도구: |\nline one\n𐐀: |\nastral line\nns:key: |\ncolon line\n</unicode_tool>";
    const blockOut = yamlXmlProtocol().parseGeneratedText({
      text: unindentedBlock,
      tools: unicodeTools,
    });
    expect(
      blockOut
        .filter((part) => part.type === "tool-call")
        .map((part) => ({
          toolName: part.toolName,
          input: JSON.parse(part.input),
        }))
    ).toEqual([
      {
        toolName: "unicode_tool",
        input: {
          도구: "line one\n",
          𐐀: "astral line\n",
          "ns:key": "colon line\n",
        },
      },
    ]);
  });
});
