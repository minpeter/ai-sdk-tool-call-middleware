import type {
  LanguageModelV4FunctionTool,
  LanguageModelV4Prompt,
} from "@ai-sdk/provider";
import { describe, expect, it } from "vitest";
import {
  sijawaraConciseXmlToolMiddleware,
  sijawaraDetailedXmlToolMiddleware,
  uiTarsToolMiddleware,
} from "../../community";
import { morphXmlProtocol } from "../../core/protocols/morph-xml/protocol";

// A value that starts on its own line after its open tag.
const PADDED_VALUE_RE = /<(location|parameter_name|recipient)>\s*\n/;

function requireTransformParams(value: unknown): (args: {
  params: {
    prompt: LanguageModelV4Prompt;
    tools: LanguageModelV4FunctionTool[];
  };
}) =>
  | Promise<{ prompt: LanguageModelV4Prompt }>
  | { prompt: LanguageModelV4Prompt } {
  if (typeof value !== "function") {
    throw new Error("transformParams is required for middleware");
  }

  return value as (args: {
    params: {
      prompt: LanguageModelV4Prompt;
      tools: LanguageModelV4FunctionTool[];
    };
  }) =>
    | Promise<{ prompt: LanguageModelV4Prompt }>
    | {
        prompt: LanguageModelV4Prompt;
      };
}

describe("community middleware prompt templates", () => {
  it("uiTarsToolMiddleware renders Input Examples in system prompt", async () => {
    const tools: LanguageModelV4FunctionTool[] = [
      {
        type: "function",
        name: "computer",
        description: "UI automation tool",
        inputSchema: {
          type: "object",
          properties: {
            action: { type: "string" },
            coordinate: {
              type: "array",
              items: { type: "number" },
            },
          },
          required: ["action"],
        },
        inputExamples: [
          {
            input: {
              action: "left_click",
              coordinate: [100, 200],
            },
          },
        ],
      } satisfies LanguageModelV4FunctionTool & {
        inputExamples: Array<{ input: unknown }>;
      },
    ];

    const transformParams = requireTransformParams(
      uiTarsToolMiddleware.transformParams
    );
    const out = await transformParams({
      params: { prompt: [], tools },
    });

    const [system] = out.prompt;
    expect(system?.role).toBe("system");
    const text = String(system?.content ?? "");
    expect(text).toContain("# Input Examples");
    expect(text).toContain("Tool: computer");
    expect(text).toContain("<tool_call>");
    expect(text).toContain("<function=computer>");
    expect(text).toContain("<parameter=coordinate>\n[100,200]\n</parameter>");
  });

  it("uiTarsToolMiddleware renders Input Examples values raw", async () => {
    const tools: LanguageModelV4FunctionTool[] = [
      {
        type: "function",
        name: "type_text",
        inputSchema: {
          type: "object",
          properties: { text: { type: "string" } },
          required: ["text"],
        },
        inputExamples: [{ input: { text: "<Ctrl+C> & </tool_call>" } }],
      } satisfies LanguageModelV4FunctionTool & {
        inputExamples: Array<{ input: unknown }>;
      },
    ];

    const transformParams = requireTransformParams(
      uiTarsToolMiddleware.transformParams
    );
    const out = await transformParams({ params: { prompt: [], tools } });
    const text = String(out.prompt[0]?.content ?? "");
    // No entity escaping; CDATA keeps call markup a value.
    expect(text).toContain(
      "<parameter=text>\n<![CDATA[<Ctrl+C> & </tool_call>]]>\n</parameter>"
    );
    expect(text).not.toContain("&amp;");
  });

  it("uiTarsToolMiddleware shows a value the parser would decode in CDATA", async () => {
    const tools: LanguageModelV4FunctionTool[] = [
      {
        type: "function",
        name: "type_text",
        inputSchema: {
          type: "object",
          properties: { text: { type: "string" } },
          required: ["text"],
        },
        inputExamples: [{ input: { text: "Tom &amp; Jerry" } }],
      } satisfies LanguageModelV4FunctionTool & {
        inputExamples: Array<{ input: unknown }>;
      },
    ];

    const transformParams = requireTransformParams(
      uiTarsToolMiddleware.transformParams
    );
    const out = await transformParams({ params: { prompt: [], tools } });
    const text = String(out.prompt[0]?.content ?? "");
    // Written bare, the parser would read it as escaped `Tom & Jerry`.
    expect(text).toContain(
      "<parameter=text>\n<![CDATA[Tom &amp; Jerry]]>\n</parameter>"
    );
  });

  it.each([
    ["sijawaraDetailedXmlToolMiddleware", sijawaraDetailedXmlToolMiddleware],
    ["sijawaraConciseXmlToolMiddleware", sijawaraConciseXmlToolMiddleware],
  ])("%s shows values inline, without padding", async (_name, middleware) => {
    // morph-xml keeps string values exactly, so a prompt that shows values on
    // their own indented line makes models send that whitespace as data.
    const transformParams = requireTransformParams(middleware.transformParams);
    const out = await transformParams({
      params: {
        prompt: [],
        tools: [
          {
            type: "function",
            name: "get_weather",
            inputSchema: {
              type: "object",
              properties: { location: { type: "string" } },
            },
          },
        ],
      },
    });
    const text = String(out.prompt[0]?.content ?? "");
    expect(text).toContain("<location>San Francisco</location>");
    expect(text).not.toContain("<parameter_name>value</parameter_name>");
    expect(text).toContain(
      "never emit literal <tool_name> or <parameter_name>"
    );
    expect(text).not.toMatch(PADDED_VALUE_RE);
  });

  it("sijawaraDetailedXmlToolMiddleware shows arrays the way its input examples and history write them", async () => {
    const sendMessages = {
      type: "function",
      name: "send_messages",
      inputSchema: {
        type: "object",
        properties: {
          recipients: { type: "array", items: { type: "string" } },
          message: { type: "string" },
        },
      },
      inputExamples: [
        { input: { recipients: ["carol@example.com"], message: "Hi" } },
      ],
    } satisfies LanguageModelV4FunctionTool & {
      inputExamples: Array<{ input: unknown }>;
    };
    const transformParams = requireTransformParams(
      sijawaraDetailedXmlToolMiddleware.transformParams
    );
    const out = await transformParams({
      params: { prompt: [], tools: [sendMessages] },
    });
    const text = String(out.prompt[0]?.content ?? "");
    expect(text).not.toContain("repeat the parameter");
    // Guidance and the rendered input example use the same <item> form.
    expect(text).toContain(
      "<recipients>\n          <item>alice@example.com</item>"
    );
    expect(text).toContain(
      "<recipients>\n    <item>carol@example.com</item>\n  </recipients>"
    );
    // And the guidance example parses to the array it shows.
    const example = text.slice(
      text.indexOf("<send_messages>"),
      text.indexOf("</send_messages>") + "</send_messages>".length
    );
    const parsed = morphXmlProtocol().parseGeneratedText({
      text: example,
      tools: [sendMessages],
    });
    expect(parsed).toMatchObject([
      {
        type: "tool-call",
        input: JSON.stringify({
          recipients: ["alice@example.com", "bob@example.com"],
          message: "Hello!",
        }),
      },
    ]);
  });

  it("sijawaraDetailedXmlToolMiddleware renders Input Examples", async () => {
    const tools: LanguageModelV4FunctionTool[] = [
      {
        type: "function",
        name: "get_weather",
        description: "Get weather by city",
        inputSchema: {
          type: "object",
          properties: {
            city: { type: "string" },
          },
          required: ["city"],
        },
        inputExamples: [
          {
            input: {
              city: "Seoul",
            },
          },
        ],
      } satisfies LanguageModelV4FunctionTool & {
        inputExamples: Array<{ input: unknown }>;
      },
    ];

    const transformParams = requireTransformParams(
      sijawaraDetailedXmlToolMiddleware.transformParams
    );
    const out = await transformParams({
      params: { prompt: [], tools },
    });

    const [system] = out.prompt;
    expect(system?.role).toBe("system");
    const text = String(system?.content ?? "");
    expect(text).toContain("# Input Examples");
    expect(text).toContain("Tool: get_weather");
    expect(text).toContain("<get_weather>");
    expect(text).toContain("<city>Seoul</city>");
  });

  it("sijawaraConciseXmlToolMiddleware renders Input Examples", async () => {
    const tools: LanguageModelV4FunctionTool[] = [
      {
        type: "function",
        name: "get_weather",
        description: "Get weather by city",
        inputSchema: {
          type: "object",
          properties: {
            city: { type: "string" },
          },
          required: ["city"],
        },
        inputExamples: [
          {
            input: {
              city: "Busan",
            },
          },
        ],
      } satisfies LanguageModelV4FunctionTool & {
        inputExamples: Array<{ input: unknown }>;
      },
    ];

    const transformParams = requireTransformParams(
      sijawaraConciseXmlToolMiddleware.transformParams
    );
    const out = await transformParams({
      params: { prompt: [], tools },
    });

    const [system] = out.prompt;
    expect(system?.role).toBe("system");
    const text = String(system?.content ?? "");
    expect(text).toContain("# Input Examples");
    expect(text).toContain("Tool: get_weather");
    expect(text).toContain("<get_weather>");
    expect(text).toContain("<city>Busan</city>");
  });

  it("sijawaraDetailedXmlToolMiddleware falls back safely for invalid XML keys", async () => {
    const tools: LanguageModelV4FunctionTool[] = [
      {
        type: "function",
        name: "get_weather",
        description: "Get weather by city",
        inputSchema: {
          type: "object",
          properties: {
            city: { type: "string" },
          },
          required: ["city"],
        },
        inputExamples: [
          {
            input: {
              "bad key": "Seoul",
            },
          },
        ],
      } satisfies LanguageModelV4FunctionTool & {
        inputExamples: Array<{ input: unknown }>;
      },
    ];

    const transformParams = requireTransformParams(
      sijawaraDetailedXmlToolMiddleware.transformParams
    );
    const out = await transformParams({
      params: { prompt: [], tools },
    });

    const [system] = out.prompt;
    expect(system?.role).toBe("system");
    const text = String(system?.content ?? "");
    expect(text).toContain("# Input Examples");
    expect(text).toContain('<get_weather>{"bad key":"Seoul"}</get_weather>');
    expect(text).not.toContain("<bad key>");
  });
});
