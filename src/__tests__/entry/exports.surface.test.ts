import { describe, expect, it } from "vitest";

import {
  createGlm5ToolResponseFormatter,
  createHermesToolResponseFormatter,
  createKExaone2ToolResponseFormatter,
  createMorphXmlToolResponseFormatter,
  createQwen3CoderXmlToolResponseFormatter,
  createToolMiddleware,
  createUserContentToolResponseTemplate,
  DEFAULT_TOOL_SYSTEM_PROMPT_PLACEMENT,
  formatToolResponseAsKExaone2,
  formatToolResponseAsYaml,
  getDroppedProviderTools,
  glm5Protocol,
  glm5SystemPromptTemplate,
  glm5ToolMiddleware,
  hermesProtocol,
  hermesSystemPromptTemplate,
  hermesToolMiddleware,
  isMiddlewareBypassed,
  kExaone2Protocol,
  kExaone2SystemPromptTemplate,
  kExaone2ToolMiddleware,
  kExaone236BProtocol,
  kExaone236BSystemPromptMessages,
  kExaone236BToolDeclaration,
  kExaone236BToolMiddleware,
  morphXmlSystemPromptTemplate,
  morphXmlToolMiddleware,
  qwen3coderSystemPromptTemplate,
  resolveLanguageModelCapabilities,
  supportsNativeToolCalling,
  toToolResponseMediaCapabilities,
  yamlXmlSystemPromptTemplate,
} from "../../index";

describe("entry exports surface", () => {
  it("exports hermesToolMiddleware", () => {
    expect(hermesToolMiddleware).toBeDefined();
  });

  it("exports morphXmlToolMiddleware", () => {
    expect(morphXmlToolMiddleware).toBeDefined();
  });

  it("exports K-EXAONE-2.0 protocol, prompt, formatter, and middleware", () => {
    expect(typeof kExaone2Protocol).toBe("function");
    expect(typeof kExaone2SystemPromptTemplate).toBe("function");
    expect(typeof createKExaone2ToolResponseFormatter).toBe("function");
    expect(typeof formatToolResponseAsKExaone2).toBe("function");
    expect(kExaone2ToolMiddleware).toBeDefined();
  });

  it("exports the complete K-EXAONE-236B surface", () => {
    expect(typeof kExaone236BProtocol).toBe("function");
    expect(typeof kExaone236BSystemPromptMessages).toBe("function");
    expect(typeof kExaone236BToolDeclaration).toBe("function");
    expect(kExaone236BToolMiddleware).toBeDefined();
    expect(DEFAULT_TOOL_SYSTEM_PROMPT_PLACEMENT).toBe("last");
    expect(getDroppedProviderTools).toBeTypeOf("function");
    expect(
      getDroppedProviderTools({
        toolCallMiddleware: {
          _internal: {
            droppedProviderTools: [
              "provider.one",
              2 as unknown as string,
              "provider.two",
            ],
          },
        },
      })
    ).toEqual(["provider.one", "provider.two"]);
  });

  it("exports the GLM-5.2 protocol, prompt, formatter, and middleware", () => {
    expect(typeof glm5Protocol).toBe("function");
    expect(typeof glm5SystemPromptTemplate).toBe("function");
    expect(typeof createGlm5ToolResponseFormatter).toBe("function");
    expect(glm5ToolMiddleware).toBeDefined();
    expect(glm5ToolMiddleware.specificationVersion).toBe("v4");
  });

  it("does not expose a provider-native GLM transport", async () => {
    // Given: the package's runtime entry surface.
    const forbiddenExports = [
      "createGlm5NativePlusMiddleware",
      "glm5NativePlusSystemPromptTemplate",
      "glm5NativePlusToolMiddleware",
    ];
    const packageEntry = await import("../../index");

    // When: provider-native GLM symbols are selected from that surface.
    const exposedForbiddenExports = forbiddenExports.filter(
      (name) => name in packageEntry
    );

    // Then: no bypass around prompt-only transport is public.
    expect(exposedForbiddenExports).toEqual([]);
  });

  it("keeps internal transport state plumbing off the package root", async () => {
    const forbiddenInternalExports = [
      "getMiddlewareInternalState",
      "setMiddlewareInternalState",
      "mergeMiddlewareInternalState",
      "createDroppedProviderToolWarnings",
      "getToolChoiceExpectedToolName",
      "decodeOriginalToolsForMiddleware",
      "extractToolCallParserOptions",
      "stripToolCallMiddlewareProviderOptions",
      "hasToolCallMiddlewareOptions",
      "getToolCallMiddlewareMode",
      "shouldBypassToolMiddleware",
      "resolveMiddlewareBypass",
    ];
    const packageEntry = await import("../../index");

    const exposed = forbiddenInternalExports.filter(
      (name) => name in packageEntry
    );
    expect(exposed).toEqual([]);
  });

  it("exports model capability helpers and bypass predicate", () => {
    expect(typeof resolveLanguageModelCapabilities).toBe("function");
    expect(typeof supportsNativeToolCalling).toBe("function");
    expect(typeof toToolResponseMediaCapabilities).toBe("function");
    expect(typeof isMiddlewareBypassed).toBe("function");
  });

  it("exports hermesProtocol", () => {
    expect(hermesProtocol).toBeDefined();
  });

  it("exports createToolMiddleware as callable function", () => {
    expect(createToolMiddleware).toBeDefined();
    expect(typeof createToolMiddleware).toBe("function");
  });

  it("exports tool-response formatter factories and system prompts", () => {
    expect(typeof createHermesToolResponseFormatter).toBe("function");
    expect(typeof createMorphXmlToolResponseFormatter).toBe("function");
    expect(typeof createQwen3CoderXmlToolResponseFormatter).toBe("function");
    expect(typeof createUserContentToolResponseTemplate).toBe("function");
    expect(typeof formatToolResponseAsYaml).toBe("function");
    expect(typeof hermesSystemPromptTemplate).toBe("function");
    expect(typeof morphXmlSystemPromptTemplate).toBe("function");
    expect(typeof qwen3coderSystemPromptTemplate).toBe("function");
    expect(typeof yamlXmlSystemPromptTemplate).toBe("function");
  });

  it("creates custom middleware with v4 specification using orthogonal strategies", () => {
    const customMiddleware = createToolMiddleware({
      protocol: hermesProtocol(),
      promptStrategy: {
        mode: "text",
        template: (tools) => `Custom template: ${JSON.stringify(tools)}`,
      },
    });

    expect(customMiddleware).toBeDefined();
    expect(customMiddleware.specificationVersion).toBe("v4");
  });
});
