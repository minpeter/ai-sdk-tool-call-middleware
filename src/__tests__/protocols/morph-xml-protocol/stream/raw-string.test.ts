import type {
  LanguageModelV4FunctionTool,
  LanguageModelV4StreamPart,
} from "@ai-sdk/provider";
import { convertReadableStreamToArray } from "@ai-sdk/provider-utils/test";
import { describe, expect, it, vi } from "vitest";
import { morphXmlProtocol } from "../../../../core/protocols/morph-xml/protocol";
import {
  pipeWithTransformer,
  stopFinishReason,
  zeroUsage,
} from "../../../test-helpers";

describe("morphXmlProtocol raw string handling in streaming", () => {
  it("captures raw inner XML for string-typed arg during streaming", async () => {
    const CHUNK_SIZE = 7;
    const protocol = morphXmlProtocol();
    const tools: LanguageModelV4FunctionTool[] = [
      {
        type: "function",
        name: "write_file",
        description: "Write a file",
        inputSchema: {
          type: "object",
          properties: {
            file_path: { type: "string" },
            content: { type: "string" },
            encoding: { type: "string" },
          },
          required: ["file_path", "content"],
        },
      },
    ];

    const transformer = protocol.createStreamParser({ tools });
    const html = "<html><body><h1>Hi</h1><p>World</p></body></html>";
    const rs = new ReadableStream<LanguageModelV4StreamPart>({
      start(ctrl) {
        const parts = [
          "<write_file>",
          "<file_path>/home/username/myfile.html</file_path>",
          "<content>",
          html,
          "</content>",
          "<encoding>utf-8</encoding>",
          "</write_file>",
        ];
        // emit in small chunks to simulate streaming
        for (const p of parts) {
          for (let i = 0; i < p.length; i += CHUNK_SIZE) {
            ctrl.enqueue({
              type: "text-delta",
              id: "t",
              delta: p.slice(i, i + CHUNK_SIZE),
            });
          }
        }
        ctrl.enqueue({
          type: "finish",
          finishReason: stopFinishReason,
          usage: zeroUsage,
        });
        ctrl.close();
      },
    });

    const out = await convertReadableStreamToArray(
      pipeWithTransformer(rs, transformer)
    );

    const tool = out.find(
      (p): p is Extract<LanguageModelV4StreamPart, { type: "tool-call" }> =>
        p.type === "tool-call"
    );
    expect(tool?.toolName).toBe("write_file");
    if (!tool) {
      throw new Error("Expected tool-call part to be present");
    }
    const args = JSON.parse(tool.input) as {
      file_path: string;
      content: string;
      encoding?: string;
    };
    expect(args.file_path).toBe("/home/username/myfile.html");
    expect(args.content).toBe(html);
    expect(args.encoding).toBe("utf-8");
  });

  it("error policy cancels the tool call without leaking raw text by default", async () => {
    const CHUNK_SIZE = 5;
    const protocol = morphXmlProtocol();
    const tools: LanguageModelV4FunctionTool[] = [
      {
        type: "function",
        name: "write_file",
        description: "Write a file",
        inputSchema: {
          type: "object",
          properties: {
            file_path: { type: "string" },
            content: { type: "string" },
          },
          required: ["file_path", "content"],
        },
      },
    ];
    const transformer = protocol.createStreamParser({ tools });
    const rs = new ReadableStream<LanguageModelV4StreamPart>({
      start(ctrl) {
        const parts = [
          "<write_file>",
          "<file_path>/tmp/file.txt</file_path>",
          "<content>part1</content>",
          "<content>part2</content>",
          "</write_file>",
        ];
        for (const p of parts) {
          for (let i = 0; i < p.length; i += CHUNK_SIZE) {
            ctrl.enqueue({
              type: "text-delta",
              id: "t",
              delta: p.slice(i, i + CHUNK_SIZE),
            });
          }
        }
        ctrl.enqueue({
          type: "finish",
          finishReason: stopFinishReason,
          usage: zeroUsage,
        });
        ctrl.close();
      },
    });
    const out = await convertReadableStreamToArray(
      pipeWithTransformer(rs, transformer)
    );
    // Entire tool call is cancelled and raw text is suppressed by default
    const textParts = out.filter(
      (p): p is Extract<LanguageModelV4StreamPart, { type: "text-delta" }> =>
        p.type === "text-delta"
    );
    const combined = textParts.map((p) => p.delta).join("");
    expect(combined).not.toContain("<write_file>");
    expect(combined).not.toContain("</write_file>");
    const hasToolCall = out.some((p) => p.type === "tool-call");
    expect(hasToolCall).toBe(false);
  });

  it("passes structured drop metadata when unclosed XML tool call is not parseable at finish", async () => {
    const onError = vi.fn();
    const protocol = morphXmlProtocol();
    const tools: LanguageModelV4FunctionTool[] = [
      {
        type: "function",
        name: "write_file",
        description: "Write a file",
        inputSchema: {
          type: "object",
          properties: {
            file_path: { type: "string" },
            content: { type: "string" },
          },
          required: ["file_path", "content"],
        },
      },
    ];
    const transformer = protocol.createStreamParser({
      tools,
      options: { onError },
    });
    const rs = new ReadableStream<LanguageModelV4StreamPart>({
      start(ctrl) {
        ctrl.enqueue({
          type: "text-delta",
          id: "t",
          delta:
            "<write_file><file_path>/tmp/file.txt</file_path><content>one</content><content>two</content>",
        });
        ctrl.enqueue({
          type: "finish",
          finishReason: stopFinishReason,
          usage: zeroUsage,
        });
        ctrl.close();
      },
    });

    await convertReadableStreamToArray(pipeWithTransformer(rs, transformer));

    expect(onError).toHaveBeenCalled();
    const finishErrorCall = onError.mock.calls.find(([message]) =>
      String(message).includes("Could not complete streaming XML tool call")
    );
    expect(finishErrorCall).toBeDefined();
    const metadata = finishErrorCall?.[1];
    expect(metadata).toMatchObject({
      toolName: "write_file",
      dropReason: "unfinished-tool-call",
    });
    expect(typeof metadata?.toolCallId).toBe("string");
    expect(metadata?.toolCall).toContain("<write_file>");
  });

  it("can emit raw text fallback when explicitly enabled", async () => {
    const CHUNK_SIZE = 5;
    const protocol = morphXmlProtocol();
    const tools: LanguageModelV4FunctionTool[] = [
      {
        type: "function",
        name: "write_file",
        description: "Write a file",
        inputSchema: {
          type: "object",
          properties: {
            file_path: { type: "string" },
            content: { type: "string" },
          },
          required: ["file_path", "content"],
        },
      },
    ];
    const transformer = protocol.createStreamParser({
      tools,
      options: { emitRawToolCallTextOnError: true },
    });
    const rs = new ReadableStream<LanguageModelV4StreamPart>({
      start(ctrl) {
        const parts = [
          "<write_file>",
          "<file_path>/tmp/file.txt</file_path>",
          "<content>part1</content>",
          "<content>part2</content>",
          "</write_file>",
        ];
        for (const p of parts) {
          for (let i = 0; i < p.length; i += CHUNK_SIZE) {
            ctrl.enqueue({
              type: "text-delta",
              id: "t",
              delta: p.slice(i, i + CHUNK_SIZE),
            });
          }
        }
        ctrl.enqueue({
          type: "finish",
          finishReason: stopFinishReason,
          usage: zeroUsage,
        });
        ctrl.close();
      },
    });
    const out = await convertReadableStreamToArray(
      pipeWithTransformer(rs, transformer)
    );
    const combined = out
      .filter(
        (p): p is Extract<LanguageModelV4StreamPart, { type: "text-delta" }> =>
          p.type === "text-delta"
      )
      .map((p) => p.delta)
      .join("");
    expect(combined).toContain("<write_file>");
    expect(combined).toContain("</write_file>");
    expect(out.some((p) => p.type === "tool-call")).toBe(false);
  });

  it("captures DOCTYPE HTML inside string-typed <content> during streaming (user-reported)", async () => {
    const CHUNK_SIZE = 11;
    const protocol = morphXmlProtocol();
    const tools: LanguageModelV4FunctionTool[] = [
      {
        type: "function",
        name: "file_write",
        description: "Write a file",
        inputSchema: {
          type: "object",
          properties: {
            path: { type: "string" },
            content: { type: "string" },
          },
          required: ["path", "content"],
        },
      },
    ];

    const transformer = protocol.createStreamParser({ tools });
    const html = `<!DOCTYPE html>\n<html lang="en"> <head> <meta charset="UTF-8"> <meta name="viewport" content="width=device-width, initial-scale=1.0"> <title>Simple HTML Page</title> </head> <body> <h1>Hello World!</h1> <p>This is a simple HTML file.</p> <button>Click Me</button> </body> </html>`;
    const rs = new ReadableStream<LanguageModelV4StreamPart>({
      start(ctrl) {
        const parts = [
          "<file_write>",
          "<path>index.html</path>",
          "<content>",
          html,
          "</content>",
          "</file_write>",
        ];
        for (const p of parts) {
          for (let i = 0; i < p.length; i += CHUNK_SIZE) {
            ctrl.enqueue({
              type: "text-delta",
              id: "t",
              delta: p.slice(i, i + CHUNK_SIZE),
            });
          }
        }
        ctrl.enqueue({
          type: "finish",
          finishReason: stopFinishReason,
          usage: zeroUsage,
        });
        ctrl.close();
      },
    });

    const out = await convertReadableStreamToArray(
      pipeWithTransformer(rs, transformer)
    );
    const tool = out.find(
      (p): p is Extract<LanguageModelV4StreamPart, { type: "tool-call" }> =>
        p.type === "tool-call"
    );
    expect(tool?.toolName).toBe("file_write");
    if (!tool) {
      throw new Error("Expected tool-call part to be present");
    }
    const args = JSON.parse(tool.input) as {
      path: string;
      content: string;
    };
    expect(args.path).toBe("index.html");
    expect(args.content).toBe(html);
  });

  it("decodes HTML the model XML-escaped inside string-typed <content> during streaming", async () => {
    const CHUNK_SIZE = 13;
    const protocol = morphXmlProtocol();
    const tools: LanguageModelV4FunctionTool[] = [
      {
        type: "function",
        name: "file_write",
        description: "Write a file",
        inputSchema: {
          type: "object",
          properties: {
            path: { type: "string" },
            content: { type: "string" },
          },
          required: ["path", "content"],
        },
      },
    ];

    const transformer = protocol.createStreamParser({ tools });
    const htmlEscaped =
      "&lt;!DOCTYPE html&gt;\n&lt;html&gt;&lt;body&gt;&lt;h1&gt;안녕&lt;/h1&gt;&lt;/body&gt;&lt;/html&gt;";
    const htmlRaw = "<!DOCTYPE html>\n<html><body><h1>안녕</h1></body></html>";
    const rs = new ReadableStream<LanguageModelV4StreamPart>({
      start(ctrl) {
        const parts = [
          "<file_write>",
          "<path>index.html</path>",
          "<content>",
          htmlEscaped,
          "</content>",
          "</file_write>",
        ];
        for (const p of parts) {
          for (let i = 0; i < p.length; i += CHUNK_SIZE) {
            ctrl.enqueue({
              type: "text-delta",
              id: "t",
              delta: p.slice(i, i + CHUNK_SIZE),
            });
          }
        }
        ctrl.enqueue({
          type: "finish",
          finishReason: stopFinishReason,
          usage: zeroUsage,
        });
        ctrl.close();
      },
    });

    const out = await convertReadableStreamToArray(
      pipeWithTransformer(rs, transformer)
    );
    const tool = out.find(
      (p): p is Extract<LanguageModelV4StreamPart, { type: "tool-call" }> =>
        p.type === "tool-call"
    );
    expect(tool?.toolName).toBe("file_write");
    if (!tool) {
      throw new Error("Expected tool-call part to be present");
    }
    const args = JSON.parse(tool.input) as { path: string; content: string };
    expect(args.path).toBe("index.html");
    // The model escaped the whole value (entities, no bare `<` or `&`).
    expect(args.content).toBe(htmlRaw);
  });

  it("keeps tool-input-delta monotonic across 4KB+ leading-newline code containing escaped-quote HTML", async () => {
    const CHUNK_SIZE = 64;
    const PAD_LENGTH = 5000;
    const onError = vi.fn();
    const protocol = morphXmlProtocol();
    const tools: LanguageModelV4FunctionTool[] = [
      {
        type: "function",
        name: "write_code",
        description: "Write code",
        inputSchema: {
          type: "object",
          properties: {
            path: { type: "string" },
            code: { type: "string" },
          },
          required: ["path", "code"],
        },
      },
    ];

    const expectedCode = `\n// ${"x".repeat(PAD_LENGTH)}\nconst html = "<div class=\\"ok\\">a < b</div>";\n`;
    const xml = `<write_code>\n  <path>src/check.js</path>\n  <code>${expectedCode}</code>\n</write_code>`;

    const transformer = protocol.createStreamParser({
      tools,
      options: { onError },
    });
    const rs = new ReadableStream<LanguageModelV4StreamPart>({
      start(ctrl) {
        for (let i = 0; i < xml.length; i += CHUNK_SIZE) {
          ctrl.enqueue({
            type: "text-delta",
            id: "t",
            delta: xml.slice(i, i + CHUNK_SIZE),
          });
        }
        ctrl.enqueue({
          type: "finish",
          finishReason: stopFinishReason,
          usage: zeroUsage,
        });
        ctrl.close();
      },
    });

    const out = await convertReadableStreamToArray(
      pipeWithTransformer(rs, transformer)
    );
    const deltas = out
      .filter(
        (
          p
        ): p is Extract<
          LanguageModelV4StreamPart,
          { type: "tool-input-delta" }
        > => p.type === "tool-input-delta"
      )
      .map((p) => p.delta)
      .join("");
    const tool = out.find(
      (p): p is Extract<LanguageModelV4StreamPart, { type: "tool-call" }> =>
        p.type === "tool-call"
    );

    expect(onError).not.toHaveBeenCalled();
    expect(tool).toBeDefined();
    expect(deltas).toBe(tool?.input);
    expect(JSON.parse(tool?.input ?? "{}")).toEqual({
      path: "src/check.js",
      code: expectedCode,
    });
  });

  it("keeps tool-input-delta monotonic when JSON-syntax array/object tags precede later XML properties", async () => {
    const CHUNK_SIZES = [1, 7];
    const protocol = morphXmlProtocol();
    const tools: LanguageModelV4FunctionTool[] = [
      {
        type: "function",
        name: "create_ticket",
        description: "Create a ticket",
        inputSchema: {
          type: "object",
          properties: {
            title: { type: "string" },
            assignee: { anyOf: [{ type: "string" }, { type: "null" }] },
            priority: { anyOf: [{ type: "number" }, { type: "null" }] },
            tags: { type: "array", items: { type: "string" } },
            meta: {
              type: "object",
              properties: {
                draft: { type: "boolean" },
                retries: { type: "number" },
                extra: { type: "object" },
              },
            },
          },
          required: ["title", "assignee", "priority", "tags", "meta"],
        },
      },
    ];

    const xml = [
      "<create_ticket>",
      "  <title>Fix &lt;null&gt; &amp; crash</title>",
      "  <assignee>null</assignee>",
      "  <priority>null</priority>",
      "  <tags>[]</tags>",
      "  <meta>",
      "    <draft>false</draft>",
      "    <retries>0</retries>",
      "    <extra>{}</extra>",
      "  </meta>",
      "</create_ticket>",
    ].join("\n");

    for (const chunkSize of CHUNK_SIZES) {
      const onError = vi.fn();
      const transformer = protocol.createStreamParser({
        tools,
        options: { onError },
      });
      const rs = new ReadableStream<LanguageModelV4StreamPart>({
        start(ctrl) {
          for (let i = 0; i < xml.length; i += chunkSize) {
            ctrl.enqueue({
              type: "text-delta",
              id: "t",
              delta: xml.slice(i, i + chunkSize),
            });
          }
          ctrl.enqueue({
            type: "finish",
            finishReason: stopFinishReason,
            usage: zeroUsage,
          });
          ctrl.close();
        },
      });

      const out = await convertReadableStreamToArray(
        pipeWithTransformer(rs, transformer)
      );
      const deltas = out
        .filter(
          (
            p
          ): p is Extract<
            LanguageModelV4StreamPart,
            { type: "tool-input-delta" }
          > => p.type === "tool-input-delta"
        )
        .map((p) => p.delta)
        .join("");
      const tool = out.find(
        (p): p is Extract<LanguageModelV4StreamPart, { type: "tool-call" }> =>
          p.type === "tool-call"
      );

      expect(onError).not.toHaveBeenCalled();
      expect(tool).toBeDefined();
      expect(deltas).toBe(tool?.input);
      expect(JSON.parse(tool?.input ?? "{}")).toEqual({
        title: "Fix <null> & crash",
        assignee: null,
        priority: null,
        tags: [],
        meta: { draft: false, retries: 0, extra: {} },
      });
    }
  });

  it("recovers foreign Qwen-style tool_call blocks in createStreamParser to match parseGeneratedText", async () => {
    const CHUNK_SIZES = [1, 7];
    const protocol = morphXmlProtocol();
    const tools: LanguageModelV4FunctionTool[] = [
      {
        type: "function",
        name: "get_weather",
        description: "Get weather",
        inputSchema: {
          type: "object",
          properties: {
            city: { type: "string" },
            unit: { type: "string" },
          },
          required: ["city", "unit"],
        },
      },
      {
        type: "function",
        name: "notify_user",
        description: "Notify user",
        inputSchema: {
          type: "object",
          properties: {
            user: { type: "string" },
            note: { anyOf: [{ type: "string" }, { type: "null" }] },
          },
          required: ["user", "note"],
        },
      },
    ];

    const foreign =
      "<tool_call><function=get_weather><parameter=city>Seoul</parameter><parameter=unit>celsius</parameter></function></tool_call>" +
      "<tool_call><function=notify_user><parameter=user>민석</parameter><parameter=note>null</parameter></function></tool_call>";

    const genCalls = protocol
      .parseGeneratedText({ text: foreign, tools })
      .filter((p) => p.type === "tool-call")
      .map((p) => ({
        toolName: p.toolName,
        input: JSON.parse(p.input),
      }));
    expect(genCalls).toEqual([
      { toolName: "get_weather", input: { city: "Seoul", unit: "celsius" } },
      { toolName: "notify_user", input: { user: "민석", note: null } },
    ]);

    for (const chunkSize of CHUNK_SIZES) {
      const transformer = protocol.createStreamParser({ tools });
      const rs = new ReadableStream<LanguageModelV4StreamPart>({
        start(ctrl) {
          for (let i = 0; i < foreign.length; i += chunkSize) {
            ctrl.enqueue({
              type: "text-delta",
              id: "t",
              delta: foreign.slice(i, i + chunkSize),
            });
          }
          ctrl.enqueue({
            type: "finish",
            finishReason: stopFinishReason,
            usage: zeroUsage,
          });
          ctrl.close();
        },
      });
      const out = await convertReadableStreamToArray(
        pipeWithTransformer(rs, transformer)
      );
      const streamCalls = out
        .filter(
          (p): p is Extract<LanguageModelV4StreamPart, { type: "tool-call" }> =>
            p.type === "tool-call"
        )
        .map((p) => ({
          toolName: p.toolName,
          input: JSON.parse(p.input),
        }));
      expect(streamCalls).toEqual(genCalls);
      expect(out.some((p) => p.type === "text-delta")).toBe(false);
    }
    expect(protocol.handlesStreamFallbackRecovery).toBe(true);
  });

  it("keeps generate/stream parity on spaced closing tags, cross-call shielding boundaries, and mid-stream deferred release", async () => {
    const protocol = morphXmlProtocol();
    const writeTools: LanguageModelV4FunctionTool[] = [
      {
        type: "function",
        name: "write",
        inputSchema: {
          type: "object",
          properties: {
            path: { type: "string" },
            body: { type: "string" },
            count: { type: "number" },
          },
        },
      },
    ];
    const cases = [
      {
        label: "whitespace after / in </ write> closing tag",
        text: "<write><body>hello </ write> world</body></ write>",
        expectedCalls: [
          { toolName: "write", input: { body: "hello </write> world" } },
        ],
        expectedText: "",
      },
      {
        label:
          "unclosed <body> before prose </body> and second call does not drop call 1",
        text: "<write><body>part 1</write> note about </body> <write><body>part 2</body></write>",
        expectedCalls: [
          { toolName: "write", input: { body: "part 1" } },
          { toolName: "write", input: { body: "part 2" } },
        ],
        expectedText: " note about </body> ",
      },
      {
        label:
          "prose </body> followed by bare text and </write> does not expand call 1",
        text: "<write><path>a</path><body>hello</write> prose mentions </body> and </write> end",
        expectedCalls: [
          { toolName: "write", input: { path: "a", body: "hello" } },
        ],
        expectedText: " prose mentions </body> and </write> end",
      },
      {
        label:
          "shielded string property followed by sibling property before outer close",
        text: "<write><body>Example: </write> more</body>\n<count>3</count>\n</write>",
        expectedCalls: [
          {
            toolName: "write",
            input: { body: "Example: </write> more", count: 3 },
          },
        ],
        expectedText: "",
      },
      {
        label:
          "shielded string property followed by sibling string property before outer close",
        text: "<write><body>p</write> q</body><path>a</path></write>",
        expectedCalls: [
          {
            toolName: "write",
            input: { body: "p</write> q", path: "a" },
          },
        ],
        expectedText: "",
      },
      {
        label:
          "shielded string property followed by self-closing tool tag before outer close",
        text: "<write><body>hello</write></body><write/></write>",
        expectedCalls: [
          {
            toolName: "write",
            input: { body: "hello</write>" },
          },
        ],
        expectedText: "",
      },
    ];

    for (const { label, text, expectedCalls, expectedText } of cases) {
      const generatedParts = protocol.parseGeneratedText({
        text,
        tools: writeTools,
      });
      const genCalls = generatedParts
        .filter((p) => p.type === "tool-call")
        .map((p) => ({ toolName: p.toolName, input: JSON.parse(p.input) }));
      const genText = generatedParts
        .filter((p) => p.type === "text")
        .map((p) => p.text)
        .join("");
      expect(genCalls, label).toEqual(expectedCalls);
      expect(genText, label).toBe(expectedText);

      for (const chunkSize of [1, 3, 7, text.length]) {
        const transformer = protocol.createStreamParser({ tools: writeTools });
        const rs = new ReadableStream<LanguageModelV4StreamPart>({
          start(ctrl) {
            for (let i = 0; i < text.length; i += chunkSize) {
              ctrl.enqueue({
                type: "text-delta",
                id: "t",
                delta: text.slice(i, i + chunkSize),
              });
            }
            ctrl.enqueue({
              type: "finish",
              finishReason: stopFinishReason,
              usage: zeroUsage,
            });
            ctrl.close();
          },
        });
        const out = await convertReadableStreamToArray(
          pipeWithTransformer(rs, transformer)
        );
        const streamCalls = out
          .filter(
            (
              p
            ): p is Extract<LanguageModelV4StreamPart, { type: "tool-call" }> =>
              p.type === "tool-call"
          )
          .map((p) => ({ toolName: p.toolName, input: JSON.parse(p.input) }));
        const streamText = out
          .filter(
            (
              p
            ): p is Extract<
              LanguageModelV4StreamPart,
              { type: "text-delta" }
            > => p.type === "text-delta"
          )
          .map((p) => p.delta)
          .join("");
        expect(streamCalls, `${label} chunk=${chunkSize}`).toEqual(
          expectedCalls
        );
        expect(streamText, `${label} chunk=${chunkSize}`).toBe(expectedText);
      }
    }

    // Mid-stream deferred release: an unclosed <body> whose </write> was
    // deferred releases Call 1 immediately once Call 2's <write> arrives,
    // without waiting for stream finish.
    const transformer = protocol.createStreamParser({ tools: writeTools });
    const writer = transformer.writable.getWriter();
    const reader = transformer.readable.getReader();
    const emitted: LanguageModelV4StreamPart[] = [];
    const readDone = (async () => {
      while (true) {
        const { value, done } = await reader.read();
        if (done) {
          break;
        }
        emitted.push(value);
      }
    })();
    await writer.write({
      type: "text-delta",
      id: "t",
      delta: "<write><path>a</path><body>hello</write> after text <write>",
    });
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(
      emitted.some(
        (p) =>
          p.type === "tool-call" &&
          p.toolName === "write" &&
          p.input === '{"path":"a","body":"hello"}'
      )
    ).toBe(true);
    await writer.write({
      type: "text-delta",
      id: "t",
      delta: "<path>b</path><body>world</body></write>",
    });
    await writer.write({
      type: "finish",
      finishReason: stopFinishReason,
      usage: zeroUsage,
    });
    await writer.close();
    await readDone;
    expect(
      emitted
        .filter((p) => p.type === "tool-call")
        .map((p) => JSON.parse(p.input))
    ).toEqual([
      { path: "a", body: "hello" },
      { path: "b", body: "world" },
    ]);

    // Split-chunk aborted open-tag tail (<path attr="1" followed by <foo/>)
    // while awaiting deferred outer close must match generate and whole-chunk stream.
    const abortedTailChunks = [
      '<write><body>hello</write></body><path attr="1"',
      "<foo/></write>",
    ];
    const abortedTailText = abortedTailChunks.join("");
    const genAborted = protocol.parseGeneratedText({
      text: abortedTailText,
      tools: writeTools,
    });
    const abortedStream = new ReadableStream<LanguageModelV4StreamPart>({
      start(ctrl) {
        for (const delta of abortedTailChunks) {
          ctrl.enqueue({ type: "text-delta", id: "t", delta });
        }
        ctrl.enqueue({
          type: "finish",
          finishReason: stopFinishReason,
          usage: zeroUsage,
        });
        ctrl.close();
      },
    });
    const abortedOut = await convertReadableStreamToArray(
      pipeWithTransformer(
        abortedStream,
        protocol.createStreamParser({ tools: writeTools })
      )
    );
    expect(
      abortedOut
        .filter(
          (p): p is Extract<LanguageModelV4StreamPart, { type: "tool-call" }> =>
            p.type === "tool-call"
        )
        .map((p) => ({ toolName: p.toolName, input: JSON.parse(p.input) }))
    ).toEqual(
      genAborted
        .filter((p) => p.type === "tool-call")
        .map((p) => ({ toolName: p.toolName, input: JSON.parse(p.input) }))
    );
    expect(
      abortedOut
        .filter(
          (
            p
          ): p is Extract<LanguageModelV4StreamPart, { type: "text-delta" }> =>
            p.type === "text-delta"
        )
        .map((p) => p.delta)
        .join("")
    ).toBe(
      genAborted
        .filter((p) => p.type === "text")
        .map((p) => p.text)
        .join("")
    );
  });
});
