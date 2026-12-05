import { readFileSync } from "node:fs";
import type { LanguageModelV4FunctionTool } from "@ai-sdk/provider";
import { describe, expect, it } from "vitest";
import { editTool, runGenerate, runStream } from "../parity-helpers";

/**
 * Models (Kimi, live) put an array parameter as JSON text inside its element:
 * `<edits>[{"oldText":"…","newText":"…"}]</edits>`. When the element holds a
 * JSON value of the schema's type and nothing else, that value is used as is:
 * markup, CDATA and entities inside its strings are not touched.
 */

const live = JSON.parse(
  readFileSync(
    new URL("../fixtures/json-array-in-element.live.json", import.meta.url),
    "utf8"
  )
) as { raw: string; expected: unknown[] };

const configTool: LanguageModelV4FunctionTool = {
  type: "function",
  name: "configure",
  inputSchema: {
    type: "object",
    properties: {
      name: { type: "string" },
      options: {
        type: "object",
        properties: { template: { type: "string" }, depth: { type: "number" } },
      },
    },
    required: ["name", "options"],
  },
};

function editCall(edits: string): string {
  return `<edit>\n<path>src/sort.js</path>\n<edits>${edits}</edits>\n</edit>`;
}

async function expectBothModes(
  text: string,
  tools: LanguageModelV4FunctionTool[],
  expected: unknown[],
  chunkSizes: readonly number[] = [1, 7, 100_000]
) {
  expect(runGenerate(text, tools).calls.map((call) => call.input)).toEqual(
    expected
  );
  for (const chunkSize of chunkSizes) {
    const streamed = await runStream(text, tools, chunkSize);
    expect(streamed.calls.map((call) => call.input)).toEqual(expected);
  }
}

describe("morph-xml: JSON inside an array/object element", () => {
  it("keeps the live Kimi edits exactly (HTML, CDATA, entities in code)", async () => {
    // Coarse chunks: 1-character chunks recompute progress per character.
    await expectBothModes(live.raw, [editTool], live.expected, [16, 100_000]);
  });

  it.each([
    "a < b",
    "Array<T>",
    '<ul class="list"></ul>',
    "Map<K, Array<T>>",
    // biome-ignore lint/suspicious/noTemplateCurlyInString: model-written JavaScript source
    "return `<![CDATA[${text}]]>`;",
    'replace(/&/g, "&amp;") // &lt;b&gt;',
    "</edits> inside a string",
    "<item>not an item</item>",
  ])("keeps %j in a JSON string as written", async (oldText) => {
    const edits = JSON.stringify([{ oldText, newText: "y" }]);
    await expectBothModes(
      editCall(edits),
      [editTool],
      [{ path: "src/sort.js", edits: [{ oldText, newText: "y" }] }]
    );
  });

  it("keeps a whole file with generics in a JSON string", async () => {
    const oldText = [
      '"use strict";',
      "/** @param {Array<T>} items @returns {Map<K, Array<T>>} */",
      "const groupBy = (items, key) =>",
      "  items.reduce((m, x) => (m.get(key(x)) ?? m.set(key(x), []).get(key(x))).push(x) && m, new Map());",
      // biome-ignore lint/suspicious/noTemplateCurlyInString: model-written JavaScript source
      "for (let i = 0; i < n; i++) if (a[i] > b) out += `<li>${a[i]}</li>`;",
    ].join("\n");
    const edits = JSON.stringify([{ oldText, newText: "" }], null, 2);
    await expectBothModes(
      editCall(`\n    ${edits}\n  `),
      [editTool],
      [{ path: "src/sort.js", edits: [{ oldText, newText: "" }] }],
      [16, 100_000]
    );
  });

  it("uses a JSON object for an object parameter", async () => {
    const options = { template: "<p>{{name}}</p> &amp;", depth: 2 };
    await expectBothModes(
      `<configure>\n<name>x</name>\n<options>${JSON.stringify(options)}</options>\n</configure>`,
      [configTool],
      [{ name: "x", options }]
    );
  });

  it("reads XML children as before when the content is not JSON", async () => {
    await expectBothModes(
      editCall("<item><oldText>[1]</oldText><newText>{}</newText></item>"),
      [editTool],
      [{ path: "src/sort.js", edits: [{ oldText: "[1]", newText: "{}" }] }]
    );
  });
});
