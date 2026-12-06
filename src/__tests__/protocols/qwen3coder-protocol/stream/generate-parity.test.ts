import type {
  LanguageModelV4FunctionTool,
  LanguageModelV4StreamPart,
} from "@ai-sdk/provider";
import { describe, expect, it } from "vitest";
import { kExaone2Protocol } from "../../../../core/protocols/k-exaone/k-exaone-2-protocol";
import { sanitizePartialParamValueForProgress } from "../../../../core/protocols/qwen3coder/param-tag-closing";
import { qwen3CoderProtocol } from "../../../../core/protocols/qwen3coder/protocol";
import {
  generateOutput,
  PARITY_CHUNK_SIZES,
  streamOutput,
} from "../parity.shared";

const tools: LanguageModelV4FunctionTool[] = [
  {
    type: "function",
    name: "complete_todo",
    inputSchema: {
      type: "object",
      properties: { id: { type: "string" } },
      required: ["id"],
    },
  },
  {
    type: "function",
    name: "register_device",
    inputSchema: {
      type: "object",
      properties: {
        serial: { type: "string" },
        region: { type: "string", enum: ["eu", "us", "apac"] },
      },
      required: ["serial", "region"],
    },
  },
  {
    type: "function",
    name: "set_quota",
    inputSchema: {
      type: "object",
      properties: {
        user_id: { type: "string" },
        quota_gb: { type: "integer" },
      },
      required: ["user_id", "quota_gb"],
    },
  },
  {
    type: "function",
    name: "read",
    inputSchema: {
      type: "object",
      properties: { path: { type: "string" } },
      required: ["path"],
    },
  },
  {
    type: "function",
    name: "greet",
    inputSchema: {
      type: "object",
      properties: { İsim: { type: "string" } },
      required: ["İsim"],
    },
  },
];

const protocols = [
  ["qwen3coder", qwen3CoderProtocol()],
  ["k-exaone-2", kExaone2Protocol()],
] as const;

const todoCall = (id: string) =>
  `<tool_call>\n<function=complete_todo>\n<parameter=id>\n${id}\n</parameter>\n</function>\n</tool_call>`;

// Live k-exaone-2 output (morph-dsv41flash-1017, multi-turn): the model
// quotes its own earlier call, including `<parameter=id>`, in prose between
// two complete calls.
const LIVE_QUOTED_PARAMETER =
  "\n\n<tool_call>\n<function=complete_todo>\n<parameter=id>\nT-8F3A\n</parameter>\n</function>\n</tool_call>\n</tool_re\n\n>The user wants me to mark 'buy milk' as complete. I found it with ID T-8F3A.\n\n>I notice the todo list only showed 'buy milk' — 'call mom' isn't in the incomplete list. Wait, the earlier turns show I added two todos. But the list_todos result only shows buy milk. That's odd. But the task is just to complete buy milk. Let me do that.\n\nI already called complete_todo in the previous turn's partial. Wait, looking at the conversation, the last assistant turn was cut off with \"assed\" — actually it seems the tool call was started but not completed. Let me look: the assistant message ends with \"<parameter=id>\\nT-8F3A\\n</parameter>\\n</function>\\n</tool_re\" — truncated. So I need to now actually complete it.\n\nI should call complete_todo with T-8F3A.\n\nAlso I should note 'call mom' wasn't in the list — but its priority is low... Actually include_completed=false only omits completed. So call mom is either completed already or missing. I might mention it. But better to just do the task and perhaps note the discrepancy briefly.\n\nActually, being careful: maybe I should verify both todos. But the main action: complete buy milk. Let me call the tool and then report, noting that 'call mom' wasn't shown in the incomplete list.\n\n<tool_call>\n<function=complete_todo>\n<parameter=id>\nT-8F3A\n</parameter>\n</function>\n</tool_call>";

// Live k-exaone-2 output (deepseek-v4-flash, error-recovery): DSML-mixed
// markup leaves stray `</parameter>` / `<parameter=region>` before a
// well-formed bare `<function=set_quota>` call.
const LIVE_DSML_MIXED =
  '\n\n<｜DSML｜ calls>\n<｜DSML｜ invoke name="register_device">\n<｜DSML｜ parameter=serial>\nabc123\n</parameter>\n<parameter=region>\neu\n</parameter>\n</function>\n<function=set_quota>\n<parameter=user_id>\nu-7\n</parameter>\n<parameter=quota_gb>\n250\n</parameter>\n</function>\n</tool_call>';

// Live k-exaone-2 output (deepseek html): `<function name="read">` attribute
// form after DSML markup, with no `<tool_call>` opener.
const LIVE_ATTRIBUTE_FORM =
  '\n\n<｜DSML｜ calls>\n<｜DSML｜ invoke name="read">\n<parameter name="path">src/escape.js</parameter>\n</function>\n<function name="read">\n<parameter name="path">src/template.js</parameter>\n</function>\n<function name="read">\n<parameter name="path">src/xml.js</parameter>\n</function>\n<function name="read">\n<parameter name="path">package.json</parameter>\n</function>\n</tool_call>';

// Live qwen3coder output (morph-dsv41flash-1017 longfile): bare
// `<function=…>` calls followed by a stray `</tool_call>`.
const LIVE_BARE_CALLS_STRAY_CLOSE =
  "\n\n<function=read>\n<parameter=path>SPEC.md</parameter>\n</function>\n<function=read>\n<parameter=path>package.json</parameter>\n</function>\n<function=read>\n<parameter=path>test/markdown.test.js</parameter>\n</function>\n</tool_call>";

const cases: [string, string, Array<{ toolName: string; input: unknown }>][] = [
  [
    "a stray <parameter=…> in prose between two calls",
    `${todoCall("A")}\nthe message ends with "<parameter=id>" here\n${todoCall("B")}`,
    [
      { toolName: "complete_todo", input: { id: "A" } },
      { toolName: "complete_todo", input: { id: "B" } },
    ],
  ],
  [
    "the live quoted-parameter output",
    LIVE_QUOTED_PARAMETER,
    [
      { toolName: "complete_todo", input: { id: "T-8F3A" } },
      { toolName: "complete_todo", input: { id: "T-8F3A" } },
    ],
  ],
  [
    "stray parameter tags before a bare <function=…> call",
    LIVE_DSML_MIXED,
    [{ toolName: "set_quota", input: { user_id: "u-7", quota_gb: 250 } }],
  ],
  [
    "the <function name=…> attribute form without a <tool_call> opener",
    LIVE_ATTRIBUTE_FORM,
    [
      { toolName: "read", input: { path: "src/template.js" } },
      { toolName: "read", input: { path: "src/xml.js" } },
      { toolName: "read", input: { path: "package.json" } },
    ],
  ],
  [
    "bare calls followed by a stray </tool_call>",
    LIVE_BARE_CALLS_STRAY_CLOSE,
    [
      { toolName: "read", input: { path: "SPEC.md" } },
      { toolName: "read", input: { path: "package.json" } },
      { toolName: "read", input: { path: "test/markdown.test.js" } },
    ],
  ],
  [
    "bare calls followed by two stray </tool_call> tags",
    "<function=read>\n<parameter=path>a</parameter>\n</function>\n</tool_call>\n</tool_call>",
    [{ toolName: "read", input: { path: "a" } }],
  ],
  // `"İ".toLowerCase()` is two UTF-16 units; the case-insensitive scans must
  // not shift the indices they slice the original text with.
  [
    "a dotted capital İ right before a bare call",
    "İ<function=read>\n<parameter=path>\na\n</parameter>\n</function>",
    [{ toolName: "read", input: { path: "a" } }],
  ],
  [
    "a dotted capital İ in prose before a <tool_call>",
    `İstanbul\n${todoCall("A")}`,
    [{ toolName: "complete_todo", input: { id: "A" } }],
  ],
  [
    "dotted capital İs in a value",
    "<tool_call>\n<function=read>\n<parameter=path>\nİİ x\n</parameter>\n</function>\n</tool_call>",
    [{ toolName: "read", input: { path: "İİ x" } }],
  ],
  [
    "a schema-named <İsim> tag",
    "<tool_call>\n<function=greet>\n<İsim>Ayşe</İsim>\n</function>\n</tool_call>",
    [{ toolName: "greet", input: { İsim: "Ayşe" } }],
  ], // Call markup inside a CDATA section in prose is prose, as in generate.
  [
    "call markup quoted in a CDATA section in prose",
    `Use <![CDATA[<function=read>\n<parameter=path>\nx\n</parameter>\n</function>]]> to read.\n${todoCall("A")}`,
    [{ toolName: "complete_todo", input: { id: "A" } }],
  ],
  // An opener whose `]]>` never comes is plain text at the end of output, so
  // the calls after it are real in both modes.
  [
    "an unterminated CDATA opener in prose before two calls",
    `Note <![CDATA[ x ${todoCall("A")} then <function=read>\n<parameter=path>\nb\n</parameter>\n</function>`,
    [
      { toolName: "complete_todo", input: { id: "A" } },
      { toolName: "read", input: { path: "b" } },
    ],
  ],
];

describe.each(protocols)("%s stream matches generate", (_name, protocol) => {
  it.each(cases)("for %s", async (_label, text, expectedCalls) => {
    const generated = generateOutput(protocol, text, tools);
    expect(generated.calls).toEqual(expectedCalls);
    expect(generated.text).not.toContain("</tool_call>");
    for (const size of PARITY_CHUNK_SIZES) {
      const streamed = await streamOutput(protocol, text, tools, size);
      expect(streamed.calls).toEqual(expectedCalls);
      expect(streamed.text).toBe(generated.text);
    }
  });

  it.each([
    [
      "a missing </function> between two calls in a <tool_call>",
      "<tool_call>\n<function=read>\n<parameter=path>\na\n</parameter>\n<function=read>\n<parameter=path>\nb\n</parameter>\n</function>\n</tool_call>",
      [
        { toolName: "read", input: { path: "a" } },
        { toolName: "read", input: { path: "b" } },
      ],
    ],
    [
      "a missing </function> between two bare calls",
      "<function=read>\n<parameter=path>\na\n</parameter>\n<function=read>\n<parameter=path>\nb\n</parameter>\n</function>",
      [
        { toolName: "read", input: { path: "a" } },
        { toolName: "read", input: { path: "b" } },
      ],
    ],
    [
      "a bare call followed by a <tool_call>",
      "<function=read>\n<parameter=path>\na<tool_call>\n<function=read>\n<parameter=path>\nb\n</parameter>\n</function>\n</tool_call>",
      [
        { toolName: "read", input: { path: "a" } },
        { toolName: "read", input: { path: "b" } },
      ],
    ],
    [
      "a call ended by its container's </tool_call>",
      "<tool_call>\n<function=read>\n<parameter=path>\na\n</parameter>\n</tool_call>\n<parameter=path>stray</parameter>",
      [{ toolName: "read", input: { path: "a" } }],
    ],
    [
      "a bare call's value bounded by a final </tool_call>",
      "<function=read>\n<parameter=path>\na</tool_call>\n",
      [{ toolName: "read", input: { path: "a" } }],
    ],
    [
      "a <tool_call name=…> value bounded by a stray </function>",
      '<tool_call name="read">\n<parameter=path>\na</function>',
      [{ toolName: "read", input: { path: "a" } }],
    ],
    [
      "a value ending in a call-opener prefix",
      "<tool_call>\n<function=read>\n<parameter=path>\na<toolbar>\n</parameter>\n</function>\n</tool_call>",
      [{ toolName: "read", input: { path: "a<toolbar>" } }],
    ],
  ] as const)(
    "returns the same calls for %s",
    async (_label, text, expected) => {
      expect(generateOutput(protocol, text, tools).calls).toEqual(expected);
      for (const size of PARITY_CHUNK_SIZES) {
        expect((await streamOutput(protocol, text, tools, size)).calls).toEqual(
          expected
        );
      }
    }
  );

  it("keeps a stray </tool_call> in the middle of prose, like generate", async () => {
    const text = `${todoCall("A")}\nsee </tool_call> here\n${todoCall("B")}`;
    const generated = generateOutput(protocol, text, tools);
    expect(generated.text).toBe("\nsee </tool_call> here\n");
    for (const size of PARITY_CHUNK_SIZES) {
      const streamed = await streamOutput(protocol, text, tools, size);
      expect(streamed.calls).toEqual(generated.calls);
      expect(streamed.text).toBe(generated.text);
    }
  });

  it("matches generate and stream when <function=name omits '>' before <parameter=...>", async () => {
    const text =
      "<tool_call>\n<function=read\n<parameter=path>src/app.ts</parameter>\n</function>\n</tool_call>";
    const expected = [{ toolName: "read", input: { path: "src/app.ts" } }];
    expect(generateOutput(protocol, text, tools).calls).toEqual(expected);
    for (const size of PARITY_CHUNK_SIZES) {
      expect(
        (await streamOutput(protocol, text, tools, size)).calls,
        `chunk=${size}`
      ).toEqual(expected);
    }
  });

  it("matches generate and stream when an XML response also contains a JSON <tool_call> block", async () => {
    const mixedCases = [
      {
        label: "XML before JSON",
        text:
          "<tool_call><function=read><parameter=path>a.ts</parameter></function></tool_call>" +
          '<tool_call>{"function":"read","parameters":{"path":"b.ts"}}</tool_call>',
      },
      {
        label: "JSON before XML",
        text:
          '<tool_call>{"function":"read","parameters":{"path":"a.ts"}}</tool_call>' +
          "<tool_call><function=read><parameter=path>b.ts</parameter></function></tool_call>",
      },
      {
        label: "JSON before wrapperless XML",
        text:
          '<tool_call>{"function":"read","parameters":{"path":"a.ts"}}</tool_call>' +
          "<function=read><parameter=path>b.ts</parameter></function>",
      },
    ];
    const expected = [
      { toolName: "read", input: { path: "a.ts" } },
      { toolName: "read", input: { path: "b.ts" } },
    ];
    for (const { label, text } of mixedCases) {
      expect(generateOutput(protocol, text, tools).calls, label).toEqual(
        expected
      );
      for (const size of PARITY_CHUNK_SIZES) {
        expect(
          (await streamOutput(protocol, text, tools, size)).calls,
          `${label} chunk=${size}`
        ).toEqual(expected);
      }
    }
  });

  it("reconciles buffered streaming deltas and roundtrips repeated parameters across array and non-array schemas", async () => {
    const ticketTools: LanguageModelV4FunctionTool[] = [
      {
        type: "function",
        name: "create_ticket",
        inputSchema: {
          type: "object",
          properties: {
            title: { type: "string" },
            tags: { type: "array", items: { type: "string" } },
            meta: {
              type: "object",
              properties: { draft: { type: "boolean" } },
            },
          },
          required: ["title"],
        },
      },
    ];
    const text =
      "<tool_call><function=create_ticket>" +
      "<parameter=title>Fix bug</parameter>" +
      "<parameter=tags>a</parameter><parameter=tags>b</parameter>" +
      "<parameter=meta>first</parameter><parameter=meta>second</parameter>" +
      "</function></tool_call>";
    const expected = [
      {
        toolName: "create_ticket",
        input: { title: "Fix bug", tags: ["a", "b"], meta: "second" },
      },
    ];
    const gen = generateOutput(protocol, text, ticketTools);
    expect(gen.calls).toEqual(expected);

    for (const size of PARITY_CHUNK_SIZES) {
      const parser = protocol.createStreamParser({ tools: ticketTools });
      const rs = new ReadableStream<LanguageModelV4StreamPart>({
        start(ctrl) {
          for (let i = 0; i < text.length; i += size) {
            ctrl.enqueue({
              type: "text-delta",
              id: "t1",
              delta: text.slice(i, i + size),
            });
          }
          ctrl.enqueue({
            type: "finish",
            finishReason: { unified: "stop", raw: "stop" },
            usage: {
              inputTokens: {
                total: 0,
                noCache: 0,
                cacheRead: 0,
                cacheWrite: 0,
              },
              outputTokens: { total: 0, text: 0, reasoning: 0 },
            },
          });
          ctrl.close();
        },
      });
      const out: LanguageModelV4StreamPart[] = [];
      const reader = rs.pipeThrough(parser).getReader();
      while (true) {
        const next = await reader.read();
        if (next.done) {
          break;
        }
        out.push(next.value);
      }
      const deltas = new Map<string, string>();
      const calls: Array<{ toolName: string; input: unknown }> = [];
      for (const part of out) {
        if (part.type === "tool-input-start") {
          deltas.set(part.id, "");
        } else if (part.type === "tool-input-delta") {
          deltas.set(part.id, (deltas.get(part.id) ?? "") + part.delta);
        } else if (part.type === "tool-call") {
          expect(deltas.get(part.toolCallId), `chunk=${size}`).toBe(part.input);
          calls.push({
            toolName: part.toolName,
            input: JSON.parse(part.input),
          });
        }
      }
      expect(calls, `chunk=${size}`).toEqual(expected);
    }

    const formatted = protocol.formatToolCall({
      type: "tool-call",
      toolCallId: "rt-1",
      toolName: "create_ticket",
      input: JSON.stringify(expected[0].input),
    });
    expect(generateOutput(protocol, formatted, ticketTools).calls).toEqual(
      expected
    );
  });

  it("matches generate and stream for closed <tool_call name> schema-tag/zero-arg blocks and unclosed nameless <function>", async () => {
    const extraTools: LanguageModelV4FunctionTool[] = [
      ...tools,
      {
        type: "function",
        name: "ping",
        inputSchema: { type: "object", properties: {} },
      },
    ];
    const parityCases = [
      {
        label: "closed <tool_call name> with schema-property tag",
        text: '<tool_call name="read"><path>a.txt</path></tool_call>',
        expected: [{ toolName: "read", input: { path: "a.txt" } }],
      },
      {
        label: "closed zero-arg <tool_call name>",
        text: '<tool_call name="ping"></tool_call>',
        expected: [{ toolName: "ping", input: {} }],
      },
      {
        label: "unclosed nameless implicit <function>",
        text: "<function>hello world",
        expected: [],
      },
      {
        label: "non-boundary <function_call> tag stays text in both modes",
        text: "hi <function_call><name>read</name><parameter=path>a</parameter></function_call> bye",
        expected: [],
      },
      {
        label: "prose <functions> tag stays text in both modes",
        text: "see <functions>hello</functions> after",
        expected: [],
      },
    ];
    for (const { label, text, expected } of parityCases) {
      const generated = generateOutput(protocol, text, extraTools);
      expect(generated.calls, label).toEqual(expected);
      for (const size of PARITY_CHUNK_SIZES) {
        const streamed = await streamOutput(protocol, text, extraTools, size);
        expect(streamed.calls, `${label} chunk=${size}`).toEqual(expected);
        expect(streamed.text, `${label} chunk=${size}`).toBe(generated.text);
      }
    }
  });

  it("shields literal <tool_call>/close tags inside named parameter bodies and handles wrapperless <function><name> in both modes", async () => {
    const docTools: LanguageModelV4FunctionTool[] = [
      {
        type: "function",
        name: "publish_doc",
        inputSchema: {
          type: "object",
          properties: {
            title: { type: "string" },
            body: { type: "string" },
          },
          required: ["title", "body"],
        },
      },
    ];
    const bodyText =
      'Example: <tool_call>ping</tool_call>, # end </publish_doc>, and {"ok": true}.';
    const shieldedCases = [
      {
        label: "literal <tool_call>ping</tool_call> inside <parameter=body>",
        text: `<tool_call>\n<function=publish_doc>\n<parameter=title>Parser Guide</parameter>\n<parameter=body>${bodyText}</parameter>\n</function>\n</tool_call>`,
        expected: [
          {
            toolName: "publish_doc",
            input: { title: "Parser Guide", body: bodyText },
          },
        ],
      },
      {
        label: "wrapperless nameless <function><name>publish_doc</name>",
        text: `<function><name>publish_doc</name><parameter=title>Guide</parameter><parameter=body>${bodyText}</parameter></function>`,
        expected: [
          {
            toolName: "publish_doc",
            input: { title: "Guide", body: bodyText },
          },
        ],
      },
      {
        label: "echoed </parameter=NAME> and </parameter=parameter> close tags",
        text: `<tool_call><function=publish_doc>\n<parameter=title>\nParser Guide\n</parameter=parameter>\n<parameter=body>\n${bodyText}\n</parameter=body>\n</function></tool_call>`,
        expected: [
          {
            toolName: "publish_doc",
            input: { title: "Parser Guide", body: bodyText },
          },
        ],
      },
      {
        label:
          "mismatched </parameter=other> inside literal body does not prematurely close <parameter=body>",
        text: "<tool_call><function=publish_doc><parameter=title>Guide</parameter=title><parameter=body>Keep </parameter=other> verbatim and <tool_call>ping</tool_call></parameter=body></function></tool_call>",
        expected: [
          {
            toolName: "publish_doc",
            input: {
              title: "Guide",
              body: "Keep </parameter=other> verbatim and <tool_call>ping</tool_call>",
            },
          },
        ],
      },
    ];
    for (const { label, text, expected } of shieldedCases) {
      const generated = generateOutput(protocol, text, docTools);
      expect(generated.calls, label).toEqual(expected);
      for (const size of PARITY_CHUNK_SIZES) {
        const streamed = await streamOutput(protocol, text, docTools, size);
        expect(streamed.calls, `${label} chunk=${size}`).toEqual(expected);
        expect(streamed.text, `${label} chunk=${size}`).toBe(generated.text);
      }
    }
  });

  it("keeps parity on trailing-quote parameter names, stray </parameter> across calls, and spaced < name> tags", async () => {
    const multiTools: LanguageModelV4FunctionTool[] = [
      {
        type: "function",
        name: "weather",
        inputSchema: {
          type: "object",
          properties: { city: { type: "string" } },
          required: ["city"],
        },
      },
      {
        type: "function",
        name: "delete_file",
        inputSchema: {
          type: "object",
          properties: { path: { type: "string" } },
          required: ["path"],
        },
      },
      {
        type: "function",
        name: "a",
        inputSchema: {
          type: "object",
          properties: { x: { type: "string" } },
        },
      },
      {
        type: "function",
        name: "b",
        inputSchema: { type: "object", properties: {} },
      },
    ];
    const regressionCases = [
      {
        label:
          "trailing stray quote on shorthand parameter name before sibling call",
        text: '<tool_call><function=weather><parameter=city">Seoul</parameter=city></function><function=delete_file><parameter=path>/tmp/a</parameter></function></tool_call>',
        expected: [
          { toolName: "weather", input: { city: "Seoul" } },
          { toolName: "delete_file", input: { path: "/tmp/a" } },
        ],
      },
      {
        label:
          "stray </parameter> in second call does not swallow call boundary",
        text: "<tool_call>\n<function=a>\n<parameter=x>\nhello\n</function>\n</tool_call>\n<tool_call>\n<function=b>\n</parameter>\n</function>\n</tool_call>",
        expected: [
          { toolName: "a", input: { x: "hello" } },
          { toolName: "b", input: {} },
        ],
      },
      {
        label: "whitespace after '<' in nameless <function>< name>...</name>",
        text: "<function>< name>weather</name><parameter=city>Seoul</parameter></function>",
        expected: [{ toolName: "weather", input: { city: "Seoul" } }],
      },
    ];
    for (const { label, text, expected } of regressionCases) {
      const generated = generateOutput(protocol, text, multiTools);
      expect(generated.calls, label).toEqual(expected);
      for (const size of PARITY_CHUNK_SIZES) {
        const streamed = await streamOutput(protocol, text, multiTools, size);
        expect(streamed.calls, `${label} chunk=${size}`).toEqual(expected);
      }
    }
  });

  it("holds back trailing close-tag prefixes before trailing spaces and stays linear on whitespace runs", () => {
    expect(
      sanitizePartialParamValueForProgress(
        { name: "text", value: "hello</parameter " },
        ["</function>"]
      )
    ).toEqual({ name: "text", value: "hello" });

    const start = performance.now();
    sanitizePartialParamValueForProgress(
      { name: "a", value: `<${" ".repeat(20_000)}x` },
      []
    );
    sanitizePartialParamValueForProgress(
      { name: "a", value: `</parameter=${" ".repeat(20_000)}<` },
      []
    );
    expect(performance.now() - start).toBeLessThan(200);
  });
});
