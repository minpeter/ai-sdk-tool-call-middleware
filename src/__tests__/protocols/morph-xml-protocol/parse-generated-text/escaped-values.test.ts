import { readFileSync } from "node:fs";
import type { LanguageModelV4FunctionTool } from "@ai-sdk/provider";
import { describe, expect, it } from "vitest";
import {
  editTool,
  runGenerate,
  runStream,
  STREAM_CHUNK_SIZES,
  stringTool,
} from "../parity-helpers";

/**
 * Some models (DeepSeek, Kimi in live runs) XML-escape the values they write
 * (`i &lt;= 10`); most write them raw (`replace(/&/g, "&amp;")`). A value is
 * decoded only when it holds an entity and no bare `<` or bare `&`, which a
 * raw writer leaves and an escaper cannot. CDATA content is never decoded.
 */

const saveTool = stringTool("save", "html");

const tagsTool: LanguageModelV4FunctionTool = {
  type: "function",
  name: "tag",
  inputSchema: {
    type: "object",
    properties: { tags: { type: "array", items: { type: "string" } } },
    required: ["tags"],
  },
};

const pairTool: LanguageModelV4FunctionTool = {
  type: "function",
  name: "pair",
  inputSchema: {
    type: "object",
    properties: {
      pair: {
        type: "array",
        prefixItems: [{ type: "string" }, { type: "number" }],
      },
    },
    required: ["pair"],
  },
};

const nullableNoteTool: LanguageModelV4FunctionTool = {
  type: "function",
  name: "note",
  inputSchema: {
    type: "object",
    properties: { text: { anyOf: [{ type: "string" }, { type: "null" }] } },
    required: ["text"],
  },
};

const ESCAPED_LOOP = "for (let i = 1; i &lt;= 10; i++) { sum += i; }\n";
const DECODED_LOOP = "for (let i = 1; i <= 10; i++) { sum += i; }\n";

/** Chunk sizes on top of the shared ones, to cut entities at every offset. */
const MORE_CHUNK_SIZES = [2, 4, 5, 6, 11, 500] as const;

async function expectSameInBothModes(
  text: string,
  tools: LanguageModelV4FunctionTool[],
  expected: unknown,
  chunkSizes: readonly number[] = STREAM_CHUNK_SIZES
) {
  const generated = runGenerate(text, tools);
  expect(generated.calls.map((call) => call.input)).toEqual([expected]);
  for (const chunkSize of chunkSizes) {
    const streamed = await runStream(text, tools, chunkSize);
    expect(streamed.calls.map((call) => call.input)).toEqual([expected]);
    // The joined progress deltas are exactly the final input.
    for (const [id, input] of Object.entries(streamed.inputs)) {
      expect(streamed.deltas[id] ?? "").toBe(input);
    }
    expect(streamed.errors).toEqual([]);
  }
}

describe("morph-xml escaped values: decoded when the model escaped all of it", () => {
  it.each([
    [
      "escaped code",
      "for (let i = 1; i &lt;= 10; i++) {}",
      "for (let i = 1; i <= 10; i++) {}",
    ],
    [
      "escaped markup",
      "&lt;Ctrl+C&gt;ahi, my name is pi&lt;Esc&gt;",
      "<Ctrl+C>ahi, my name is pi<Esc>",
    ],
    ["double-escaped markup", "&amp;lt;Ctrl+C&amp;gt;", "&lt;Ctrl+C&gt;"],
    ["numeric references", "&#39;quoted&#39; &#x26; &#38;", "'quoted' & &"],
    [
      "an escaped `&&` next to a raw `>`",
      "a &lt; b &amp;&amp; c > d",
      "a < b && c > d",
    ],
  ])("decodes %s", async (_label, value, decoded) => {
    await expectSameInBothModes(
      `<save>\n  <html>${value}</html>\n</save>`,
      [saveTool],
      { html: decoded },
      [...STREAM_CHUNK_SIZES, ...MORE_CHUNK_SIZES]
    );
  });

  it("decodes long escaped code, streaming only what the final value starts with", async () => {
    // Over 1 KB, so stream progress emits the value while it is still open.
    const value = `let sum = 0;\n${ESCAPED_LOOP.repeat(60)}console.log(sum);`;
    const decoded = `let sum = 0;\n${DECODED_LOOP.repeat(60)}console.log(sum);`;
    await expectSameInBothModes(
      `<save>\n  <html>${value}</html>\n</save>`,
      [saveTool],
      { html: decoded },
      [...STREAM_CHUNK_SIZES, ...MORE_CHUNK_SIZES]
    );
  });

  it("streams long raw code that turns out raw after its first entity", async () => {
    // Undecided at the first `&lt;`; the bare `&` later shows it is raw.
    const value = `${ESCAPED_LOOP.repeat(40)}text.replace(/&/g, "&amp;");\n${ESCAPED_LOOP.repeat(10)}`;
    await expectSameInBothModes(
      `<save>\n  <html>${value}</html>\n</save>`,
      [saveTool],
      { html: value },
      [...STREAM_CHUNK_SIZES, ...MORE_CHUNK_SIZES]
    );
  });

  it("decodes the live DeepSeek/Kimi output with escaped code", async () => {
    const raw = readFileSync(
      new URL("../fixtures/escaped-code.live.txt", import.meta.url),
      "utf8"
    );
    const runScript = stringTool("run_script", "코드", "언어");
    await expectSameInBothModes(
      raw,
      [runScript],
      {
        코드: "let sum = 0;\nfor (let i = 1; i <= 10; i++) {\n  if (i === 5) {\n    continue;\n  }\n  sum += i;\n}\nconsole.log(sum);",
        언어: "javascript",
      },
      [...STREAM_CHUNK_SIZES, ...MORE_CHUNK_SIZES]
    );
  });

  it("decodes escaped strings in nested objects, array and tuple items, and nullable strings", async () => {
    await expectSameInBothModes(
      "<edit><path>a.js</path><edits><item><oldText>i &lt; n</oldText><newText>i &lt;= n &amp;&amp; ok</newText></item></edits></edit>",
      [editTool],
      { path: "a.js", edits: [{ oldText: "i < n", newText: "i <= n && ok" }] }
    );
    await expectSameInBothModes(
      "<tag>\n  <tags>\n    <item>R&amp;D</item>\n    <item>&lt;b&gt;</item>\n    <item>AT&T</item>\n  </tags>\n</tag>",
      [tagsTool],
      { tags: ["R&D", "<b>", "AT&T"] }
    );
    await expectSameInBothModes(
      "<pair><pair><item>Tom &amp; Jerry</item><item>2</item></pair></pair>",
      [pairTool],
      { pair: ["Tom & Jerry", 2] }
    );
    await expectSameInBothModes(
      "<note><text>a &lt; b</text></note>",
      [nullableNoteTool],
      { text: "a < b" }
    );
  });
});

describe("morph-xml escaped values: raw values and CDATA stay as written", () => {
  it.each([
    ["escaping code with a bare `&`", 'text.replace(/&/g, "&amp;")'],
    ["markup with entities", "<li>One &amp; two</li>"],
    ["entities next to a bare `&&`", "a &lt; b && c"],
    ["a bare `&` before an entity", "AT&T &amp; co"],
    ["an entity cut short", "x &lt"],
  ])("keeps %s", async (_label, value) => {
    await expectSameInBothModes(
      `<save>\n  <html>${value}</html>\n</save>`,
      [saveTool],
      { html: value },
      [...STREAM_CHUNK_SIZES, ...MORE_CHUNK_SIZES]
    );
  });

  it("keeps a value raw when the repair read a bare `<` in it", async () => {
    // `a < b` is not markup: the repair keeps the `<`, so the value was
    // written raw and `&amp;` is literal.
    await expectSameInBothModes(
      "<save><html>if (a < b) return x &amp;&amp; y;</html></save>",
      [saveTool],
      { html: "if (a < b) return x &amp;&amp; y;" }
    );
    await expectSameInBothModes(
      "<tag><tags><item>a < b &amp; c</item></tags></tag>",
      [tagsTool],
      { tags: ["a < b &amp; c"] }
    );
  });

  it("does not decode CDATA content", async () => {
    await expectSameInBothModes(
      "<save><html><![CDATA[Tom &amp; Jerry]]></html></save>",
      [saveTool],
      { html: "Tom &amp; Jerry" }
    );
    await expectSameInBothModes(
      "<save><html>i &lt; n <![CDATA[&amp;]]></html></save>",
      [saveTool],
      { html: "i &lt; n &amp;" }
    );
    await expectSameInBothModes(
      "<tag><tags><item><![CDATA[Tom &amp; Jerry]]></item><item>Tom &amp; Jerry</item></tags></tag>",
      [tagsTool],
      { tags: ["Tom &amp; Jerry", "Tom & Jerry"] }
    );
    await expectSameInBothModes(
      "<edit><path>a.js</path><edits><item><oldText><![CDATA[a &lt; b]]></oldText><newText>a &lt; b</newText></item></edits></edit>",
      [editTool],
      { path: "a.js", edits: [{ oldText: "a &lt; b", newText: "a < b" }] }
    );
  });

  it("streams a long CDATA value with entities verbatim", async () => {
    const value = `<![CDATA[${ESCAPED_LOOP.repeat(40)}]]>`;
    await expectSameInBothModes(
      `<save>\n  <html>${value}</html>\n</save>`,
      [saveTool],
      { html: ESCAPED_LOOP.repeat(40) },
      [...STREAM_CHUNK_SIZES, ...MORE_CHUNK_SIZES]
    );
  });

  it("keeps raw JSON entities verbatim while decoding angle-escaped inline JSON", async () => {
    // JSON without angle-entity escaping (or with bare `<` / `&`) stays verbatim.
    await expectSameInBothModes(
      '<edit><path>a.js</path><edits>[{"oldText": "a &amp; b", "newText": "<span>i &lt;= n</span>"}]</edits></edit>',
      [editTool],
      {
        path: "a.js",
        edits: [{ oldText: "a &amp; b", newText: "<span>i &lt;= n</span>" }],
      }
    );
    // Inline JSON that XML-escaped `<`/`>` with no bare `<` or `&` decodes text entities.
    await expectSameInBothModes(
      '<edit><path>a.js</path><edits>[{"oldText": "i &lt; n", "newText": "i &lt;= n"}]</edits></edit>',
      [editTool],
      { path: "a.js", edits: [{ oldText: "i < n", newText: "i <= n" }] }
    );
  });

  it("decodes nested XML string leaves and angle-escaped inline JSON inside anyOf union objects", async () => {
    const queryTool: LanguageModelV4FunctionTool = {
      type: "function",
      name: "run_query",
      inputSchema: {
        type: "object",
        properties: {
          target: {
            anyOf: [
              {
                type: "object",
                properties: {
                  kind: { const: "sql" },
                  sql: { type: "string" },
                },
                required: ["kind", "sql"],
                additionalProperties: false,
              },
              {
                type: "object",
                properties: {
                  kind: { const: "id" },
                  id: { type: "integer" },
                },
                required: ["kind", "id"],
                additionalProperties: false,
              },
            ],
          },
        },
        required: ["target"],
      },
    };
    await expectSameInBothModes(
      "<run_query><target><kind>sql</kind><sql>SELECT id FROM users WHERE age &gt;= 20 AND role &lt;&gt; 'guest'</sql></target></run_query>",
      [queryTool],
      {
        target: {
          kind: "sql",
          sql: "SELECT id FROM users WHERE age >= 20 AND role <> 'guest'",
        },
      }
    );
    await expectSameInBothModes(
      '<run_query><target>{"kind":"sql","sql":"SELECT id FROM users WHERE role &lt;> \'guest\'"}</target></run_query>',
      [queryTool],
      {
        target: {
          kind: "sql",
          sql: "SELECT id FROM users WHERE role <> 'guest'",
        },
      }
    );
    await expectSameInBothModes(
      '<run_query><target>{"kind":"sql","sql":"SELECT \'<tag>\' AND &amp;"}</target></run_query>',
      [queryTool],
      {
        target: {
          kind: "sql",
          sql: "SELECT '<tag>' AND &amp;",
        },
      }
    );
  });

  it("decodes XML-escaped string items inside anyOf array unions", async () => {
    const unionArrayTool: LanguageModelV4FunctionTool = {
      type: "function",
      name: "filter_rules",
      inputSchema: {
        type: "object",
        properties: {
          items: {
            anyOf: [
              { type: "array", items: { type: "string" }, maxItems: 2 },
              { type: "array", items: { type: "string" }, minItems: 3 },
            ],
          },
        },
        required: ["items"],
      },
    };
    await expectSameInBothModes(
      "<filter_rules><items><item>a &gt;= b</item><item>c &lt;= d</item></items></filter_rules>",
      [unionArrayTool],
      { items: ["a >= b", "c <= d"] }
    );
  });
});
