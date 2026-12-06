import type { LanguageModelV4FunctionTool } from "@ai-sdk/provider";
import { describe, expect, it, vi } from "vitest";
import { kExaone2Protocol } from "../../../../core/protocols/k-exaone/k-exaone-2-protocol";
import { qwen3CoderProtocol } from "../../../../core/protocols/qwen3coder/protocol";
import {
  generateOutput,
  PARITY_CHUNK_SIZES,
  streamOutput,
} from "../parity.shared";

const tools: LanguageModelV4FunctionTool[] = [
  {
    type: "function",
    name: "write_file",
    inputSchema: {
      type: "object",
      properties: { path: { type: "string" }, content: { type: "string" } },
      required: ["path"],
    },
  },
];

const protocols = [
  ["qwen3coder", qwen3CoderProtocol()],
  ["k-exaone-2", kExaone2Protocol()],
] as const;

const OPEN =
  "<tool_call>\n<function=write_file>\n<parameter=path>\n/tmp/a.txt\n</parameter>\n";
const PATH_ONLY = [{ toolName: "write_file", input: { path: "/tmp/a.txt" } }];

// The output ends inside a parameter (EOS or a stop sequence mid-value):
// no tool call in either mode, rather than running a partial value.
const CUT_INSIDE_A_PARAMETER: [string, string][] = [
  ["a wrapped value", `${OPEN}<parameter=content>\nline 1\nline 2\nli`],
  [
    "a bare <function=…> value",
    "<function=write_file>\n<parameter=path>\n/tmp/a\n</parameter>\n<parameter=content>\nli",
  ],
  ["a partial close tag", `${OPEN}<parameter=content>\nx\n</param`],
  ["a parameter open tag", `${OPEN}<parameter=cont`],
  ["a bare parameter tag name", `${OPEN}<parameter`],
  [
    "a nameless parameter value",
    "<tool_call>\n<function=write_file>\n<parameter>path</parameter>\n/tmp/x",
  ],
  ["a nameless parameter's name", `${OPEN}<parameter>cont`],
  ["a nameless parameter's name close tag", `${OPEN}<parameter>content</para`],
  [
    "a value inside a <tool_call name=…> wrapper",
    '<tool_call name="write_file">\n<parameter=path>\n/tmp/x',
  ],
  ["an unterminated CDATA value", `${OPEN}<parameter=content><![CDATA[a </`],
];

// Every parameter is closed and only the call's close tags are missing:
// the call is complete, so both modes emit it.
const ONLY_CLOSE_TAGS_MISSING: [string, string, unknown[]][] = [
  ["</function> and </tool_call> missing", OPEN, PATH_ONLY],
  ["a partial </function>", `${OPEN}</func`, PATH_ONLY],
  ["a lone '<'", `${OPEN}<`, PATH_ONLY],
  ["</tool_call> missing", `${OPEN}</function>\n`, PATH_ONLY],
  [
    "a bare call's </function> missing",
    "<function=write_file>\n<parameter=path>\n/tmp/a\n</parameter>\n",
    [{ toolName: "write_file", input: { path: "/tmp/a" } }],
  ],
  [
    "a value bounded by the next parameter",
    `${OPEN}<parameter=content>\nabc\n<parameter=path>\n/b\n</parameter>\n`,
    [
      {
        toolName: "write_file",
        // `path` is `{ type: "string" }`, so repeating it overrides rather than
        // promoting to a schema-invalid array.
        input: { path: "/b", content: "abc" },
      },
    ],
  ],
];

describe.each(protocols)(
  "%s output cut off inside a call",
  (_name, protocol) => {
    it.each(CUT_INSIDE_A_PARAMETER)(
      "drops a call cut inside %s",
      async (_label, text) => {
        const onGenerateError = vi.fn();
        const generated = generateOutput(protocol, text, tools, {
          onError: onGenerateError,
        });
        expect(generated.calls).toEqual([]);
        // Generate keeps the dropped markup as text, like any call it cannot use.
        expect(generated.text).toBe(text);
        expect(JSON.stringify(onGenerateError.mock.calls)).toContain(
          "unfinished-tool-call"
        );

        for (const size of PARITY_CHUNK_SIZES) {
          const onStreamError = vi.fn();
          const streamed = await streamOutput(protocol, text, tools, size, {
            onError: onStreamError,
          });
          expect(streamed.calls).toEqual([]);
          // Stream suppresses malformed call markup by default.
          expect(streamed.text).toBe("");
          expect(JSON.stringify(onStreamError.mock.calls)).toContain(
            "unfinished-tool-call"
          );
          // A started tool input is closed, never left dangling.
          const starts = streamed.parts.filter(
            (part) => part.type === "tool-input-start"
          ).length;
          const ends = streamed.parts.filter(
            (part) => part.type === "tool-input-end"
          ).length;
          expect(ends).toBe(starts);
        }
      },
      // Every chunk size per case: slow under a loaded parallel run.
      20_000
    );

    it("emits the raw text of a cut-off call in stream when asked to", async () => {
      const text = `${OPEN}<parameter=content>\nline 1\nli`;
      const streamed = await streamOutput(protocol, text, tools, 3, {
        emitRawToolCallTextOnError: true,
      });
      expect(streamed.calls).toEqual([]);
      expect(streamed.text).toBe(text);
    });

    it.each(ONLY_CLOSE_TAGS_MISSING)(
      "emits a call with %s",
      async (_label, text, expected) => {
        expect(generateOutput(protocol, text, tools).calls).toEqual(expected);
        for (const size of PARITY_CHUNK_SIZES) {
          expect(
            (await streamOutput(protocol, text, tools, size)).calls
          ).toEqual(expected);
        }
      }
    );

    it("keeps the complete calls before the one that was cut off", async () => {
      const text = `${OPEN}</function>\n<function=write_file>\n<parameter=path>\n/b`;
      const generated = generateOutput(protocol, text, tools);
      expect(generated.calls).toEqual(PATH_ONLY);
      for (const size of PARITY_CHUNK_SIZES) {
        expect((await streamOutput(protocol, text, tools, size)).calls).toEqual(
          PATH_ONLY
        );
      }
    });

    it("keeps generate/stream parity for schema-param truncation and CDATA </tool_call> at finish", async () => {
      const truncated =
        '<tool_call name="write_file"><path>a.txt</path><content>abc';
      expect(generateOutput(protocol, truncated, tools).calls).toEqual([]);
      for (const size of [1, 7, truncated.length]) {
        expect(
          (await streamOutput(protocol, truncated, tools, size)).calls
        ).toEqual([]);
      }

      const withCdata =
        '<tool_call name="write_file"><path>a.txt</path><content><![CDATA[</tool_call>]]></content>';
      const expected = [
        {
          toolName: "write_file",
          input: { path: "a.txt", content: "</tool_call>" },
        },
      ];
      expect(generateOutput(protocol, withCdata, tools).calls).toEqual(
        expected
      );
      for (const size of [1, 7, withCdata.length]) {
        expect(
          (await streamOutput(protocol, withCdata, tools, size)).calls
        ).toEqual(expected);
      }
    });

    it("does not duplicate trailing text when a wrapperless call is truncated inside a parameter open tag", () => {
      for (const text of [
        "<function=write_file><parameter=path>a.txt</parameter><parameter=content",
        "<function=write_file><parameter=path>a.txt</parameter><parameter>content",
        "<function=write_file><parameter=path>a.txt</parameter><content",
      ]) {
        const out = generateOutput(protocol, text, tools);
        expect(out.calls, text).toEqual([]);
        expect(out.text, text).toBe(text);
      }
    });

    it("keeps preceding complete calls when finish salvage sees a trailing truncated call", async () => {
      const mixed =
        "<tool_call><function=write_file><path>a.txt</path><content>ok</content></function><function=write_file><path>b.txt</path><content>cut";
      const expected = [
        { toolName: "write_file", input: { path: "a.txt", content: "ok" } },
      ];
      expect(generateOutput(protocol, mixed, tools).calls).toEqual(expected);
      for (const size of [1, 7, mixed.length]) {
        expect(
          (await streamOutput(protocol, mixed, tools, size)).calls,
          `chunk=${size}`
        ).toEqual(expected);
      }
    });

    it("keeps generate/stream parity for spaced </ tool_call > closing tags and nested schema/parameter tags", async () => {
      const spacedClose =
        "<tool_call><function=write_file><parameter=path>a.txt</parameter></function>< / tool_call >after";
      expect(generateOutput(protocol, spacedClose, tools)).toEqual({
        calls: [{ toolName: "write_file", input: { path: "a.txt" } }],
        text: "after",
      });
      for (const size of [1, 5, spacedClose.length]) {
        expect(
          await streamOutput(protocol, spacedClose, tools, size),
          `spacedClose chunk=${size}`
        ).toMatchObject({
          calls: [{ toolName: "write_file", input: { path: "a.txt" } }],
          text: "after",
        });
      }

      const htmlTools: LanguageModelV4FunctionTool[] = [
        {
          type: "function",
          name: "save_doc",
          inputSchema: {
            type: "object",
            properties: {
              title: { type: "string" },
              html: { type: "string" },
            },
            required: ["title", "html"],
          },
        },
      ];
      const nestedHtml =
        "<tool_call>\n<function=save_doc>\n<parameter=title>\nMy Page\n</parameter>\n<parameter=html>\n<title>My Page</title>\n</parameter>\n</function>\n</tool_call>";
      const expectedHtml = [
        {
          toolName: "save_doc",
          input: { title: "My Page", html: "<title>My Page</title>" },
        },
      ];
      expect(generateOutput(protocol, nestedHtml, htmlTools).calls).toEqual(
        expectedHtml
      );
      for (const size of [1, 5, nestedHtml.length]) {
        expect(
          (await streamOutput(protocol, nestedHtml, htmlTools, size)).calls,
          `nestedHtml chunk=${size}`
        ).toEqual(expectedHtml);
      }

      const nestedParam =
        "<tool_call><function=save_doc><parameter=html><parameter=title>x</parameter></parameter><parameter=title>y</parameter></function></tool_call>";
      const expectedNestedParam = [
        {
          toolName: "save_doc",
          input: { html: "<parameter=title>x</parameter>", title: "y" },
        },
      ];
      expect(generateOutput(protocol, nestedParam, htmlTools).calls).toEqual(
        expectedNestedParam
      );
      for (const size of [1, 5, nestedParam.length]) {
        expect(
          (await streamOutput(protocol, nestedParam, htmlTools, size)).calls,
          `nestedParam chunk=${size}`
        ).toEqual(expectedNestedParam);
      }
    });

    it("skips a bare nameless <function> prose tag before closed calls inside an unclosed <tool_call> in both generate and stream", async () => {
      const qwen = qwen3CoderProtocol();
      const text =
        "<tool_call> discuss <function> syntax then emit:\n" +
        "<function=write_file><parameter=path>a.ts</parameter><parameter=content>ok</parameter></function>\n" +
        "<function=write_file><parameter=path>b.ts</parameter><parameter=content>ok2</parameter></function>";
      const expected = [
        { toolName: "write_file", input: { path: "a.ts", content: "ok" } },
        { toolName: "write_file", input: { path: "b.ts", content: "ok2" } },
      ];
      expect(generateOutput(qwen, text, tools).calls).toEqual(expected);
      for (const size of [1, 7, text.length]) {
        expect(
          (await streamOutput(qwen, text, tools, size)).calls,
          `chunk=${size}`
        ).toEqual(expected);
      }

      // Bare <function> prose in a gap must never inherit the outer <tool_call name="..."> attribute.
      const namedOuter =
        '<tool_call name="write_file"> discuss <function> syntax\n' +
        "<function=write_file><parameter=path>a.ts</parameter><parameter=content>ok</parameter></function></tool_call>";
      const expectedSingle = [
        { toolName: "write_file", input: { path: "a.ts", content: "ok" } },
      ];
      expect(generateOutput(qwen, namedOuter, tools).calls).toEqual(
        expectedSingle
      );
      for (const size of [1, 7, namedOuter.length]) {
        expect(
          (await streamOutput(qwen, namedOuter, tools, size)).calls,
          `namedOuter chunk=${size}`
        ).toEqual(expectedSingle);
      }

      const sensitiveGap =
        "<tool_call><function=bad><parameter=constructor>1</parameter>" +
        "<function=write_file><parameter=path>a.ts</parameter><parameter=content>ok</parameter></function></tool_call>";
      const genSensitive = generateOutput(qwen, sensitiveGap, tools);
      expect(genSensitive.calls).toEqual([]);
      expect(genSensitive.text).not.toContain("constructor");
      for (const size of [1, 7, sensitiveGap.length]) {
        const streamed = await streamOutput(qwen, sensitiveGap, tools, size);
        expect(
          streamed.calls.some((call) => call.toolName === "bad"),
          `sensitiveGap chunk=${size}`
        ).toBe(false);
        expect(streamed.text, `sensitiveGap chunk=${size}`).not.toContain(
          "constructor"
        );
      }
    });
  }
);
