import { readFileSync } from "node:fs";
import type { LanguageModelV4FunctionTool } from "@ai-sdk/provider";
import { describe, expect, it } from "vitest";
import { scanTopLevelElements } from "../../../../rxml/core/top-level-elements";
import { editTool, runGenerate, runStream } from "../parity-helpers";

/**
 * Models (Kimi, Gemini, DeepSeek, live) put an array or object parameter as
 * JSON text inside its element: `<edits>[{"oldText":"…","newText":"…"}]</edits>`.
 * Raw JSON is used as is (markup, CDATA, and literal entities are not touched).
 * When an XML-aware model escapes `<`/`>` inside inline JSON (`&lt;`, `&gt;`)
 * with no bare `<` or bare `&` anywhere in the JSON element, XML text entities
 * (`&lt;`, `&gt;`, `&amp;`) inside string values are decoded in a single pass.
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

  it("decodes XML text entities inside angle-escaped inline JSON (Gemini/Kimi/DeepSeek live)", async () => {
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
              },
              {
                type: "object",
                properties: {
                  kind: { const: "id" },
                  id: { type: "integer" },
                },
                required: ["kind", "id"],
              },
            ],
          },
          filters: {
            type: "array",
            items: {
              type: "object",
              properties: {
                field: { type: "string" },
                op: { type: "string" },
                value: { type: "string" },
              },
            },
          },
        },
        required: ["target", "filters"],
      },
    };

    const expected = [
      {
        target: {
          kind: "sql",
          sql: "SELECT id FROM users WHERE age >= 20 AND role <> 'guest'",
        },
        filters: [{ field: "active", op: "=", value: "true" }],
      },
    ];

    const cases = [
      // Fully angle-escaped (&gt; and &lt;&gt;) — Gemini 4 Carbon / K-EXAONE / AgnesAI
      `<run_query>
  <target>{"kind": "sql", "sql": "SELECT id FROM users WHERE age &gt;= 20 AND role &lt;&gt; 'guest'"}</target>
  <filters>[{"field": "active", "op": "=", "value": "true"}]</filters>
</run_query>`,
      // Minimal < escaping (raw >=, escaped &lt;>) — Kimi / DeepSeek
      `<run_query>
  <target>{"kind":"sql","sql":"SELECT id FROM users WHERE age >= 20 AND role &lt;> 'guest'"}</target>
  <filters>[{"field":"active","op":"=","value":"true"}]</filters>
</run_query>`,
    ];

    for (const raw of cases) {
      await expectBothModes(
        raw,
        [queryTool],
        expected,
        [1, 2, 3, 5, 7, 16, 100_000]
      );
      for (const chunkSize of [1, 3, 7, 100_000]) {
        const streamed = await runStream(raw, [queryTool], chunkSize);
        for (const [id, input] of Object.entries(streamed.inputs)) {
          expect(streamed.deltas[id] ?? "").toBe(input);
        }
        expect(streamed.errors).toEqual([]);
      }
    }
  });

  it("decodes &lt;, &gt;, &amp; in a single pass across nested JSON strings without double-decoding", async () => {
    const raw = `<edit>
  <path>src/check.js</path>
  <edits>[{"oldText":"a &lt; b &amp;&amp; c &gt; d","newText":"&amp;lt;b&amp;gt; &amp; &quot;q&quot; &#39;x&#39;"}]</edits>
</edit>`;
    await expectBothModes(
      raw,
      [editTool],
      [
        {
          path: "src/check.js",
          edits: [
            {
              oldText: "a < b && c > d",
              newText: "&lt;b&gt; & &quot;q&quot; &#39;x&#39;",
            },
          ],
        },
      ]
    );
  });

  it("preserves literal &amp;, &quot;, &apos;, and numeric refs when no angle entity is present", async () => {
    const options = {
      template: "&amp; &quot;ok&quot; &apos;x&apos; &#39;y&#39;",
      depth: 1,
    };
    await expectBothModes(
      `<configure>\n<name>x</name>\n<options>${JSON.stringify(options)}</options>\n</configure>`,
      [configTool],
      [{ name: "x", options }]
    );
  });

  it("keeps the whole JSON element raw when any bare < or bare & appears in it", async () => {
    const mixedLt = [{ oldText: "x &lt; y", newText: "<b>raw</b>" }];
    await expectBothModes(
      editCall(JSON.stringify(mixedLt)),
      [editTool],
      [{ path: "src/sort.js", edits: mixedLt }]
    );

    const mixedAmp = [{ oldText: "x &lt; y", newText: "AT&T" }];
    await expectBothModes(
      editCall(JSON.stringify(mixedAmp)),
      [editTool],
      [{ path: "src/sort.js", edits: mixedAmp }]
    );
  });

  it("decodes nested arrays, objects, and preserves non-string primitives in angle-escaped inline JSON", async () => {
    const nestedTool: LanguageModelV4FunctionTool = {
      type: "function",
      name: "batch",
      inputSchema: {
        type: "object",
        properties: {
          rows: { type: "array" },
          meta: { type: "object" },
        },
        required: ["rows", "meta"],
      },
    };
    const raw = `<batch>
  <rows>[["a &lt; b", "plain"], 42, null, {"sql": "x &gt;= 1"}]</rows>
  <meta>{"nested": {"expr": "p &lt; q"}, "count": 2, "empty": null}</meta>
</batch>`;
    await expectBothModes(
      raw,
      [nestedTool],
      [
        {
          rows: [["a < b", "plain"], 42, null, { sql: "x >= 1" }],
          meta: { nested: { expr: "p < q" }, count: 2, empty: null },
        },
      ]
    );
  });

  it("never mutates object keys or invokes prototype setters when decoding JSON string leaves", async () => {
    const recordTool: LanguageModelV4FunctionTool = {
      type: "function",
      name: "set_map",
      inputSchema: {
        type: "object",
        properties: {
          entries: {
            type: "object",
            additionalProperties: { type: "string" },
          },
        },
        required: ["entries"],
      },
    };
    const raw = `<set_map><entries>{"a&lt;b":"x &lt; y"}</entries></set_map>`;
    await expectBothModes(
      raw,
      [recordTool],
      [{ entries: { "a&lt;b": "x < y" } }]
    );

    const protoRaw = `<set_map><entries>{"__proto__":"&lt;safe&gt;"}</entries></set_map>`;
    const protoGen = runGenerate(protoRaw, [recordTool]);
    expect(protoGen.calls).toEqual([]);
    expect(protoGen.text).toBe("");
    expect(Object.keys(Object.prototype)).toEqual([]);

    const nestedProtoRaw = `<set_map><entries>{"__proto__":{"polluted":"&lt;x&gt;"}}</entries></set_map>`;
    const nestedProtoGen = runGenerate(nestedProtoRaw, [recordTool]);
    expect(nestedProtoGen.calls).toEqual([]);
    expect(nestedProtoGen.text).toBe("");
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
    expect(Object.keys(Object.prototype)).toEqual([]);

    // Also verify the low-level JSON scanner directly preserves Object.prototype
    // and defines `__proto__` as an own data property without triggering setters.
    const scanned = scanTopLevelElements(
      `<entries>{"__proto__":"&lt;safe&gt;"}</entries>`,
      { rawTextNames: new Set(), jsonNames: new Set(["entries"]) }
    );
    const scannedJson = scanned.elements[0]?.json as Record<string, unknown>;
    expect(Object.getPrototypeOf(scannedJson)).toBe(Object.prototype);
    expect(
      Object.getOwnPropertyDescriptor(scannedJson, "__proto__")?.value
    ).toBe("<safe>");
    expect(Object.keys(Object.prototype)).toEqual([]);
  });
});
