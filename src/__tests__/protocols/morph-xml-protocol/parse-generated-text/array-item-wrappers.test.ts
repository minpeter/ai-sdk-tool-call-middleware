import type { LanguageModelV4FunctionTool } from "@ai-sdk/provider";
import { describe, expect, it } from "vitest";
import {
  editTool,
  runGenerate,
  runStream,
  STREAM_CHUNK_SIZES,
} from "../parity-helpers";

/**
 * The morph-xml prompt never says how to write an array of objects, so
 * models pick a wrapper for each item: `<item>`, `<edit>` (named like the
 * tool), `<object>`, or `<array><object>…</object></array>`. Every single
 * repeated child element works as an item wrapper.
 */

const oldText1 =
  'function renderTemplate(template, data) {\n  throw new Error("renderTemplate: not implemented");\n}';
const newText1 =
  "function renderTemplate(template, data) {\n  return template;\n}";

// Live: deepseek-v4-flash + sijawara-concise, html task, step 1.
const liveEditWrapper = `<edit>\n  <path>src/template.js</path>\n  <edits>\n    <edit>\n      <oldText>${oldText1}</oldText>\n      <newText>${newText1}</newText>\n    </edit>\n  </edits>\n</edit>`;

// Live: kimi-latest + morph-xml, korean task, step 1.
const koreanEdits = [
  {
    oldText:
      "  const 마지막 = 단어[단어.length - 1];\n  // 버그: 받침이 있으면 '있을때'를 써야 합니다.\n  return 단어 + (받침있음(마지막) ? 없을때 : 있을때);",
    newText:
      "  const 마지막 = 단어[단어.length - 1];\n  const 종성값 = 종성(마지막);\n  // '으로/로'는 받침이 없거나 'ㄹ' 받침일 때 '로'를 씁니다.\n  const 받침없음 = 쌍 === \"으로/로\" ? 종성값 === 0 || 종성값 === 8 : !받침있음(마지막);\n  return 단어 + (받침없음 ? 없을때 : 있을때);",
  },
  {
    oldText: '  const 때 = 시 < 12 ? "좋은 아침이에요" : "안녕하세요";',
    newText:
      '  const 때 = 시 < 12 ? "좋은 아침이에요" : 시 < 18 ? "좋은 오후예요" : "좋은 저녁이에요";',
  },
];
const liveArrayObject = `<edit>\n  <path>src/josa.js</path>\n  <edits>\n    <array>\n${koreanEdits
  .map(
    (edit) =>
      `      <object>\n        <oldText>${edit.oldText}</oldText>\n        <newText>${edit.newText}</newText>\n      </object>\n`
  )
  .join("")}    </array>\n  </edits>\n</edit>`;

const tagTool: LanguageModelV4FunctionTool = {
  type: "function",
  name: "tag",
  inputSchema: {
    type: "object",
    properties: { tags: { type: "array", items: { type: "string" } } },
    required: ["tags"],
  },
};

async function expectBothModes(
  text: string,
  tools: LanguageModelV4FunctionTool[],
  expected: unknown
) {
  const generated = runGenerate(text, tools);
  expect(generated.calls.map((call) => call.input)).toEqual([expected]);
  expect(generated.text.trim()).toBe("");
  for (const chunkSize of STREAM_CHUNK_SIZES) {
    const streamed = await runStream(text, tools, chunkSize);
    expect(streamed.calls.map((call) => call.input)).toEqual([expected]);
    expect(streamed.text.trim()).toBe("");
  }
}

describe("morph-xml: array items in any single wrapper element", () => {
  it("reads <edit> item wrappers inside tool edit, without leaking text in stream", async () => {
    await expectBothModes(liveEditWrapper, [editTool], {
      path: "src/template.js",
      edits: [{ oldText: oldText1, newText: newText1 }],
    });
  }, 20_000);

  it("reads <array><object> item wrappers", async () => {
    await expectBothModes(liveArrayObject, [editTool], {
      path: "src/josa.js",
      edits: koreanEdits,
    });
  });

  it.each(["item", "edit", "entry", "object", "editsItem"])(
    "reads two <%s> items",
    async (wrapper) => {
      const items = [
        { oldText: "a < b", newText: "x" },
        { oldText: "c", newText: "<d>" },
      ];
      const body = items
        .map(
          (item) =>
            `<${wrapper}><oldText>${item.oldText}</oldText><newText>${item.newText}</newText></${wrapper}>`
        )
        .join("");
      await expectBothModes(
        `<edit><path>p</path><edits>${body}</edits></edit>`,
        [editTool],
        { path: "p", edits: items }
      );
    }
  );

  it("reads a single item written without a wrapper", async () => {
    await expectBothModes(
      "<edit><path>p</path><edits><oldText>a</oldText><newText>b</newText></edits></edit>",
      [editTool],
      { path: "p", edits: [{ oldText: "a", newText: "b" }] }
    );
  });

  it.each(["item", "edit"])(
    "reads <%s> item wrappers of a nullable array",
    async (wrapper) => {
      const nullableEditTool: LanguageModelV4FunctionTool = {
        type: "function",
        name: "edit",
        inputSchema: {
          type: "object",
          properties: {
            path: { type: "string" },
            edits: {
              anyOf: [
                (editTool.inputSchema as { properties: { edits: unknown } })
                  .properties.edits,
                { type: "null" },
              ],
            },
          },
        },
      };
      const items = [
        { oldText: "a", newText: "b" },
        { oldText: "c", newText: "d" },
      ];
      for (const list of [items, items.slice(0, 1)]) {
        const body = list
          .map(
            (item) =>
              `<${wrapper}><oldText>${item.oldText}</oldText><newText>${item.newText}</newText></${wrapper}>`
          )
          .join("");
        await expectBothModes(
          `<edit><path>p</path><edits>${body}</edits></edit>`,
          [nullableEditTool],
          { path: "p", edits: list }
        );
      }
    }
  );

  it("reads string items in any wrapper", async () => {
    await expectBothModes(
      "<tag><tags><tag>a, b</tag><tag>01</tag></tags></tag>",
      [tagTool],
      { tags: ["a, b", "01"] }
    );
  });
});
