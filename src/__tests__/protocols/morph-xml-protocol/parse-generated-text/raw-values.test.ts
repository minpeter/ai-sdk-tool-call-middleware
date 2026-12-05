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
 * Values arrive as the model wrote them: XML entities stay as written unless
 * the model escaped the whole value (see escaped-values.test.ts), and CDATA
 * sections are unwrapped (markers removed, content verbatim). Most models do
 * not escape values, and decoding corrupted code such as
 * `replace(/&/g, "&amp;")` in live runs.
 */

const saveTool = stringTool("save", "html");
const codeModeTool = stringTool("code_mode", "js");

const tagsTool: LanguageModelV4FunctionTool = {
  type: "function",
  name: "tag",
  inputSchema: {
    type: "object",
    properties: { tags: { type: "array", items: { type: "string" } } },
    required: ["tags"],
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

async function expectSameInBothModes(
  text: string,
  tools: LanguageModelV4FunctionTool[],
  expected: unknown
) {
  const generated = runGenerate(text, tools);
  expect(generated.calls.map((call) => call.input)).toEqual([expected]);
  for (const chunkSize of STREAM_CHUNK_SIZES) {
    const streamed = await runStream(text, tools, chunkSize);
    expect(streamed.calls.map((call) => call.input)).toEqual([expected]);
    // Progress deltas stay a prefix of the final input.
    for (const [id, input] of Object.entries(streamed.inputs)) {
      expect(streamed.deltas[id] ?? "").toBe(input);
    }
    expect(streamed.errors).toEqual([]);
  }
}

describe("morph-xml raw values: entities in a raw value stay as written", () => {
  it.each([
    ["an HTML snippet", "<li>One &amp; two</li>"],
    ["escaping code", 'return String(value).replace(/&/g, "&amp;");'],
    ["escaped markup next to a bare &", "&lt;Ctrl+C&gt; & pi&lt;Esc&gt;"],
    ["double-escaped markup next to a bare <", "a < b &amp;lt;Ctrl+C&amp;gt;"],
    ["numeric references next to a bare &", "&#39;quoted&#39; & &#38;"],
    ["entities next to a bare <", "if (a < b && c &lt; d) {}"],
  ])("keeps %s", async (_label, value) => {
    await expectSameInBothModes(
      `<save>\n  <html>${value}</html>\n</save>`,
      [saveTool],
      {
        html: value,
      }
    );
  });

  it("keeps entities in nested object strings and array items", async () => {
    const oldText = 'replace(/&/g, "&amp;")';
    const newText =
      'replace(/[&<>"\']/g, (c) => ({ "&": "&amp;", "<": "&lt;" })[c])';
    await expectSameInBothModes(
      `<edit>\n  <path>src/escape.js</path>\n  <edits>\n    <item>\n      <oldText>${oldText}</oldText>\n      <newText>${newText}</newText>\n    </item>\n  </edits>\n</edit>`,
      [editTool],
      { path: "src/escape.js", edits: [{ oldText, newText }] }
    );
    await expectSameInBothModes(
      "<tag>\n  <tags>\n    <item>AT&T R&amp;D</item>\n    <item>&lt;b&gt; && x</item>\n  </tags>\n</tag>",
      [tagsTool],
      { tags: ["AT&T R&amp;D", "&lt;b&gt; && x"] }
    );
  });

  it("keeps strings inside nullable containers raw", async () => {
    const value = "  if (a &lt; b) <b>x</b>  ";
    const nested = (container: unknown): LanguageModelV4FunctionTool => ({
      type: "function",
      name: "cfg",
      inputSchema: {
        type: "object",
        properties: { config: { anyOf: [container, { type: "null" }] } },
      },
    });
    const objectSchema = {
      type: "object",
      properties: { code: { type: "string" } },
    };
    await expectSameInBothModes(
      `<cfg><config><code>${value}</code></config></cfg>`,
      [nested(objectSchema)],
      { config: { code: value } }
    );
    await expectSameInBothModes(
      `<cfg><config><item><code>${value}</code></item></config></cfg>`,
      [nested({ type: "array", items: objectSchema })],
      { config: [{ code: value }] }
    );
  });

  it("keeps nullable string values raw", async () => {
    await expectSameInBothModes(
      "<note>\n  <text>a &amp; <b>bold</b></text>\n</note>",
      [nullableNoteTool],
      { text: "a &amp; <b>bold</b>" }
    );
  });
});

describe("morph-xml raw values: CDATA sections are unwrapped", () => {
  it("unwraps a CDATA value", async () => {
    await expectSameInBothModes(
      "<code_mode>\n  <js><![CDATA[return a < b && c > d;]]></js>\n</code_mode>",
      [codeModeTool],
      { js: "return a < b && c > d;" }
    );
  });

  it("keeps entities inside CDATA verbatim", async () => {
    await expectSameInBothModes(
      "<save><html><![CDATA[<p>&amp;</p>]]></html></save>",
      [saveTool],
      { html: "<p>&amp;</p>" }
    );
  });

  it("concatenates several sections and surrounding text in order", async () => {
    await expectSameInBothModes(
      "<save><html>a &amp; <![CDATA[<b>]]> mid <![CDATA[]]]]><![CDATA[>]]> end</html></save>",
      [saveTool],
      { html: "a &amp; <b> mid ]]> end" }
    );
  });

  it("keeps a closing tag inside CDATA as value text", async () => {
    await expectSameInBothModes(
      "<save><html><![CDATA[x </html></save> y]]></html></save>",
      [saveTool],
      { html: "x </html></save> y" }
    );
  });

  it("keeps markers in another case as written (CDATA markers are case-sensitive)", async () => {
    // Every boundary scan (call end, argument end, the formatter) only
    // treats `<![CDATA[` as a section, so the value keeps what was written.
    await expectSameInBothModes(
      "<save><html><![cdata[x < y]]></html></save>",
      [saveTool],
      { html: "<![cdata[x < y]]>" }
    );
  });

  it("unwraps CDATA in nested object strings", async () => {
    await expectSameInBothModes(
      "<edit><path>a.js</path><edits><item><oldText><![CDATA[a < b]]></oldText><newText>c</newText></item></edits></edit>",
      [editTool],
      { path: "a.js", edits: [{ oldText: "a < b", newText: "c" }] }
    );
  });

  it("unwraps the live code_mode program written in CDATA", async () => {
    const raw = readFileSync(
      new URL("../fixtures/code-mode-cdata.live.txt", import.meta.url),
      "utf8"
    );
    const start = raw.indexOf("<![CDATA[") + "<![CDATA[".length;
    const program = raw.slice(start, raw.lastIndexOf("]]>"));
    await expectSameInBothModes(raw, [codeModeTool], { js: program });
    expect(program.startsWith("\nconst customer: any")).toBe(true);
  });
});
