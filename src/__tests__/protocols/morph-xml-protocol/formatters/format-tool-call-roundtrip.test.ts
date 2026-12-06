import type { LanguageModelV4FunctionTool } from "@ai-sdk/provider";
import { describe, expect, it } from "vitest";
import { morphXmlProtocol } from "../../../../core/protocols/morph-xml/protocol";
import {
  editTool,
  runGenerate,
  runStream,
  stringTool,
} from "../parity-helpers";

/**
 * Converted-text history renders earlier calls with `formatToolCall`; the
 * model's next reply is parsed with the same protocol, so the rendering must
 * parse back to the original input exactly.
 */

const S = { type: "string" };

const probeTool: LanguageModelV4FunctionTool = {
  type: "function",
  name: "probe",
  inputSchema: {
    type: "object",
    properties: {
      maybe_num: { anyOf: [{ type: "number" }, { type: "null" }] },
      maybe_text: { anyOf: [S, { type: "null" }] },
      list: { type: "array", items: S },
      empty_list: { type: "array", items: S },
      nested: {
        type: "object",
        properties: {
          a: { type: "integer" },
          b: { type: "array", items: { type: "object" } },
        },
        required: ["a", "b"],
      },
      markup: S,
      after: S,
      opt: S,
      empty: S,
      obj: { type: "object" },
      nums: { type: "array", items: { type: "number" } },
      flag: { type: "boolean" },
      matrix: {
        type: "array",
        items: {
          type: "array",
          items: {
            type: "object",
            properties: { x: S, y: { type: "array", items: S } },
          },
        },
      },
      words: { type: "array", items: S },
    },
    required: ["maybe_num", "list", "empty_list", "nested", "markup", "after"],
  },
};

const writeTool = stringTool("write", "path", "content");

function format(toolName: string, input: unknown): string {
  return morphXmlProtocol().formatToolCall({
    type: "tool-call",
    toolCallId: "call-1",
    toolName,
    input: JSON.stringify(input),
  });
}

async function expectRoundTrip(
  toolName: string,
  input: unknown,
  tools: LanguageModelV4FunctionTool[]
) {
  const text = format(toolName, input);
  const generated = runGenerate(text, tools);
  expect(generated.calls).toEqual([{ toolName, input }]);
  expect(generated.text).toBe("");
  // Valid parser input: no repair or mismatch report on the way.
  expect(generated.errors).toEqual([]);
  // Coarse chunks: these calls are long, and 1-character chunks recompute the
  // progress input for every character (see raw-values.test.ts for those).
  for (const chunkSize of [5, 64, 100_000]) {
    const streamed = await runStream(text, tools, chunkSize);
    expect(streamed.calls).toEqual([{ toolName, input }]);
    expect(streamed.text).toBe("");
    expect(streamed.errors).toEqual([]);
  }
}

describe("morph-xml formatToolCall round trip", () => {
  it("round-trips null, empty containers, markup and the literal 'null'", async () => {
    // From the live-workflow history repro.
    await expectRoundTrip(
      "probe",
      {
        maybe_num: null,
        maybe_text: null,
        list: ["null"],
        empty_list: [],
        nested: { a: 0, b: [] },
        markup: "</probe>",
        after: "kept?",
        opt: "null",
        empty: "",
        obj: {},
      },
      [probeTool]
    );
  });

  it("round-trips numbers, booleans, nested arrays of objects and odd string items", async () => {
    await expectRoundTrip(
      "probe",
      {
        maybe_num: 1.5,
        list: ["a, b", "01", "1.0", "true", "[1]", " padded ", "<tag>", ""],
        empty_list: [],
        nested: { a: -3, b: [{}, { k: "v" }] },
        markup: "<probe>not a call</probe>",
        after: "x",
        nums: [1, 2.5, -3, 0],
        flag: false,
        matrix: [[{ x: " a ", y: ["1", " <b> ", ""] }], [], [{ x: "", y: [] }]],
        words: ["line\nbreak", "tab\tbed"],
      },
      [probeTool]
    );
  });

  it("round-trips the pi edit and write calls from the live history repro", async () => {
    await expectRoundTrip(
      "edit",
      {
        path: "src/a.js",
        edits: [
          {
            oldText: "\tif (a < b) {\n\t\treturn x && y;\n\t}",
            newText: '\treturn "&amp;";',
          },
          { oldText: "</edit>", newText: "<edits>]]></edits>" },
        ],
      },
      [editTool]
    );
    await expectRoundTrip(
      "write",
      { path: "src/b.js", content: 'const s = "<p>&amp;</p>";\n' },
      [writeTool]
    );
  });

  it.each([
    ["a number", { type: "number" }, [1, 2]],
    [
      "an object",
      { type: "object", properties: { x: { type: "number" } } },
      [{ x: 1 }, { x: 2 }],
    ],
    ["an array", { type: "array", items: S }, [["a", "b"], ["c"]]],
    ["a string", S, ["a", "<b>"]],
  ])(
    "round-trips object items whose only property is `item`, holding %s",
    async (_label, itemSchema, values) => {
      // The array wrapper is `<item>` too: one item must not lose a level.
      const itemTool: LanguageModelV4FunctionTool = {
        type: "function",
        name: "list",
        inputSchema: {
          type: "object",
          properties: {
            list: {
              type: "array",
              items: { type: "object", properties: { item: itemSchema } },
            },
          },
        },
      };
      for (const count of [1, 2]) {
        const list = (values as unknown[])
          .slice(0, count)
          .map((item) => ({ item }));
        await expectRoundTrip("list", { list }, [itemTool]);
      }
    }
  );

  it.each(["1invalid_name", "get-weather", "a.b", "ns:tool", "-x", "도구"])(
    "round-trips a call of a tool named %s",
    async (name) => {
      await expectRoundTrip(name, { path: "p", content: "c" }, [
        stringTool(name, "path", "content"),
      ]);
    }
  );

  it("round-trips a tuple whose string items look like numbers", async () => {
    const tupleTool: LanguageModelV4FunctionTool = {
      type: "function",
      name: "pair",
      inputSchema: {
        type: "object",
        properties: {
          pair: {
            type: "array",
            prefixItems: [S, { type: "number" }, S],
          },
        },
      },
    };
    await expectRoundTrip("pair", { pair: ["01", 2, "1.0"] }, [tupleTool]);
  });

  it.each([
    ["leading and trailing whitespace", "  lead\n\ttrail \n"],
    ["entities", "a &amp; b &lt;c&gt; &#39; &#x26;"],
    ["CDATA markers", "x ]]> y <![CDATA[z]]> w"],
    ["its own closing tag", "a </content> b"],
    ["the tool's closing tag", "a </write> b"],
    ["the tool's opening tag", "a <write> b"],
    [
      "code with comparisons",
      "if (a <b) { return '</' + \"div>\"; } // <!-- x",
    ],
    [
      "JS code with backslash-escaped HTML attributes and trailing newline",
      'function check(n) {\n  const html = "<div class=\\"ok\\">a < b && c > d</div>";\n  return html;\n}\n',
    ],
    [
      "leading and trailing whitespace around escaped-quote HTML and apostrophe",
      '\n  const s = "<div title=\\"don\'t\\">a < b</div>";\n  ',
    ],
  ])("round-trips a string with %s", async (_label, content) => {
    await expectRoundTrip("write", { path: "p", content }, [writeTool]);
  });

  it("round-trips comment, processing instruction, and declaration openers split across sibling fields", async () => {
    const pairTool = stringTool("two", "a", "b");
    await expectRoundTrip("two", { a: "x <!-- y", b: "z --> w" }, [pairTool]);
    await expectRoundTrip("two", { a: "x <?php y", b: "z ?> w" }, [pairTool]);
    await expectRoundTrip("two", { a: "x <!DOCTYPE html", b: "z > w" }, [
      pairTool,
    ]);
    // Lowercase `<![cdata[` and non-declaration `<!b` stay raw and still round-trip.
    expect(format("two", { a: "<![cdata[", b: "<!b" })).toBe(
      "<two>\n  <a><![cdata[</a>\n  <b><!b</b>\n</two>"
    );
    await expectRoundTrip("two", { a: "<![cdata[", b: "<!b" }, [pairTool]);
  });

  it("round-trips literal entities the parser would otherwise decode", async () => {
    // `Tom &amp; Jerry` has an entity and no bare `<` or `&`: written raw,
    // it would read as a value the model escaped and decode to `Tom & Jerry`.
    await expectRoundTrip("write", { path: "p", content: "Tom &amp; Jerry" }, [
      writeTool,
    ]);
    await expectRoundTrip(
      "edit",
      {
        path: "&lt;a&gt;.js",
        edits: [{ oldText: "Tom &amp; Jerry", newText: "Tom & Jerry" }],
      },
      [editTool]
    );
    await expectRoundTrip(
      "probe",
      {
        maybe_num: null,
        maybe_text: "&#39;x&#39;",
        list: ["Tom &amp; Jerry", "Tom & Jerry", "i &lt;= n"],
        empty_list: [],
        nested: { a: 1, b: [] },
        markup: "&lt;b&gt;",
        after: "a &amp;&amp; b",
      },
      [probeTool]
    );
  });

  it("writes values raw, using CDATA only when a value would break parsing", () => {
    expect(
      format("write", { path: "a&b <i>", content: "x </write> ]]> y" })
    ).toBe(
      "<write>\n  <path>a&b <i></path>\n  <content><![CDATA[x </write> ]]]]><![CDATA[> y]]></content>\n</write>"
    );
    // Escaped-looking text is kept by CDATA; text with a bare `&` is raw.
    expect(
      format("write", { path: "Tom & Jerry", content: "Tom &amp; Jerry" })
    ).toBe(
      "<write>\n  <path>Tom & Jerry</path>\n  <content><![CDATA[Tom &amp; Jerry]]></content>\n</write>"
    );
    expect(format("probe", { maybe_num: null, list: [], obj: {} })).toBe(
      "<probe>\n  <maybe_num>null</maybe_num>\n  <list></list>\n  <obj></obj>\n</probe>"
    );
    expect(format("probe", { list: ["a", "b"] })).toBe(
      "<probe>\n  <list>\n    <item>a</item>\n    <item>b</item>\n  </list>\n</probe>"
    );
  });

  it("round-trips tag-like text boundaries, multi-CDATA array whitespace, nullable containers, and item-named object properties", async () => {
    await expectRoundTrip(
      "write",
      { path: "a.ts", content: "if (x <write=1>)" },
      [writeTool]
    );
    await expectRoundTrip(
      "write",
      { path: "a.ts", content: 'const s = "</write";' },
      [writeTool]
    );
    await expectRoundTrip("write", { path: "a.ts", content: "a</write!>" }, [
      writeTool,
    ]);

    const sayTool: LanguageModelV4FunctionTool = {
      type: "function",
      name: "say",
      inputSchema: {
        type: "object",
        properties: { message: { type: "string" } },
      },
    };
    const sayText = '<say><message>"</"</message></say>';
    expect(runGenerate(sayText, [sayTool]).calls).toEqual([
      { toolName: "say", input: { message: '"</"' } },
    ]);

    const nullableContainerTool: LanguageModelV4FunctionTool = {
      type: "function",
      name: "nullable_box",
      inputSchema: {
        type: "object",
        properties: {
          arr: {
            anyOf: [
              { type: "array", items: { type: "string" } },
              { type: "null" },
            ],
          },
          obj: { type: ["object", "null"] },
          nested: {
            anyOf: [
              {
                type: "object",
                properties: {
                  sub: {
                    anyOf: [
                      { type: "array", items: { type: "string" } },
                      { type: "null" },
                    ],
                  },
                },
              },
              { type: "null" },
            ],
          },
        },
      },
    };
    await expectRoundTrip(
      "nullable_box",
      { arr: [], obj: {}, nested: { sub: [] } },
      [nullableContainerTool]
    );
    await expectRoundTrip(
      "nullable_box",
      { arr: null, obj: null, nested: null },
      [nullableContainerTool]
    );

    const cdataArrTool: LanguageModelV4FunctionTool = {
      type: "function",
      name: "cdata_arr",
      inputSchema: {
        type: "object",
        properties: {
          arr: { type: "array", items: { type: "string" } },
          items: {
            type: "array",
            items: {
              type: "object",
              properties: {
                item: { type: "string" },
                code: { type: "string" },
              },
            },
          },
        },
      },
    };
    await expectRoundTrip(
      "cdata_arr",
      {
        arr: ["  a]]>b  "],
        items: [{ item: "a < b &amp; c", code: "x < y &amp; z" }],
      },
      [cdataArrTool]
    );

    const tupleAndAdditionalTool: LanguageModelV4FunctionTool = {
      type: "function",
      name: "tuple_box",
      inputSchema: {
        type: "object",
        properties: {
          t: {
            type: "array",
            prefixItems: [
              {
                anyOf: [
                  { type: "object", properties: { a: { type: "string" } } },
                  { type: "null" },
                ],
              },
              {
                anyOf: [
                  { type: "array", items: { type: "string" } },
                  { type: "null" },
                ],
              },
            ],
          },
          itemTuple: {
            type: "array",
            prefixItems: [
              { type: "object", properties: { item: { type: "string" } } },
            ],
          },
          m: {
            type: "object",
            additionalProperties: {
              anyOf: [
                { type: "array", items: { type: "string" } },
                { type: "null" },
              ],
            },
          },
          strMap: {
            type: "object",
            additionalProperties: { type: "string" },
          },
          untypedObj: { type: "object" },
          untypedArr: { type: "array" },
        },
      },
    };
    await expectRoundTrip(
      "tuple_box",
      {
        t: [{}, []],
        itemTuple: [{ item: "hello" }],
        m: { k: [] },
        strMap: { k: "  a]]>b  " },
        untypedObj: { text: "  a]]>b  " },
        untypedArr: ["  x]]>y  "],
      },
      [tupleAndAdditionalTool]
    );

    // Mixed text + CDATA spaces in array string items stay preserved.
    const mixedCdata =
      "<cdata_arr><arr><item><![CDATA[hello]]> <![CDATA[world]]></item><item>hello <![CDATA[world]]></item></arr></cdata_arr>";
    expect(runGenerate(mixedCdata, [cdataArrTool]).calls).toEqual([
      {
        toolName: "cdata_arr",
        input: { arr: ["hello world", "hello world"] },
      },
    ]);

    // Depth-aware string shielding preserves nested same-name markup.
    const nestedTitleTool: LanguageModelV4FunctionTool = {
      type: "function",
      name: "doc",
      inputSchema: {
        type: "object",
        properties: {
          title: { type: "string" },
          html: { type: "string" },
        },
        required: ["title", "html"],
      },
    };
    const nestedSameName =
      "<doc><title><title>Nested Title</title></title><html><head><title>Doc</title></head></html></doc>";
    expect(runGenerate(nestedSameName, [nestedTitleTool]).calls).toEqual([
      {
        toolName: "doc",
        input: {
          title: "<title>Nested Title</title>",
          html: "<head><title>Doc</title></head>",
        },
      },
    ]);

    // Malformed nested foreign markup must never unwrap into a non-object root string.
    const malformedForeign =
      "<doc><parameter=title>Fix <null> & crash</parameter></doc>";
    const malformedCalls = runGenerate(malformedForeign, [
      nestedTitleTool,
    ]).calls;
    expect(malformedCalls).toHaveLength(1);
    expect(typeof malformedCalls[0]?.input).toBe("object");
    expect(malformedCalls[0]?.input).not.toBeNull();
    expect(Array.isArray(malformedCalls[0]?.input)).toBe(false);
    await expectRoundTrip(
      "doc",
      malformedCalls[0]?.input as Record<string, unknown>,
      [nestedTitleTool]
    );

    // Fallback balancing preserves literal `__RXML_PLACEHOLDER_*` tokens in other fields.
    const literalPlaceholder =
      "<doc><title><b>ok</b></title><html>__RXML_PLACEHOLDER_title_7_16__ <unclosed></html></doc>";
    const placeholderCalls = runGenerate(literalPlaceholder, [
      nestedTitleTool,
    ]).calls;
    expect(placeholderCalls).toEqual([
      {
        toolName: "doc",
        input: {
          title: "<b>ok</b>",
          html: "__RXML_PLACEHOLDER_title_7_16__ <unclosed>",
        },
      },
    ]);
  });
});
