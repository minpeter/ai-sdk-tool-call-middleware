import type {
  LanguageModelV4CallOptions,
  LanguageModelV4Middleware,
} from "@ai-sdk/provider";
import type { TCMProtocol } from "./core/protocols/protocol-interface";
import { isProtocolFactory } from "./core/protocols/protocol-interface";
import { resetDebugSummary } from "./core/utils/diagnostics/debug-summary";
import type { ToolActivationStrategy } from "./core/utils/transport/model-capabilities";
import { resolveMiddlewareBypass } from "./core/utils/transport/model-capabilities";
import type { ToolCallMiddlewareProviderOptions } from "./core/utils/transport/provider-options";
import { stripToolCallMiddlewareProviderOptions } from "./core/utils/transport/provider-options";
import { wrapGenerate as wrapGenerateHandler } from "./generate-handler";
import { wrapStream as wrapStreamHandler } from "./stream-handler";
import type {
  ToolHistoryStrategy,
  ToolPromptStrategy,
} from "./transform-handler";
import { transformParams } from "./transform-handler";

export function createToolMiddleware({
  protocol,
  promptStrategy,
  historyStrategy = { mode: "converted-text" },
  activation,
}: {
  protocol: TCMProtocol | (() => TCMProtocol);
  promptStrategy: ToolPromptStrategy;
  historyStrategy?: ToolHistoryStrategy;
  activation?: ToolActivationStrategy;
}): LanguageModelV4Middleware {
  const resolvedProtocol = isProtocolFactory(protocol) ? protocol() : protocol;

  return {
    specificationVersion: "v4",
    wrapStream: ({ doStream, doGenerate, params, model }) => {
      const providerParams = stripToolCallMiddlewareProviderOptions(params);
      // Only invoke `model` directly when stripping actually removed
      // `toolCallMiddleware` so callers passing an instrumented thunk without
      // middleware options are not bypassed. When stripping does occur,
      // `model.doStream`/`model.doGenerate` receives the sanitized params
      // directly (bypassing custom wrapper thunks; under `wrapLanguageModel`,
      // `model` already wraps any inner middlewares).
      const didStrip = providerParams !== params;
      const invokeDoStream =
        didStrip && typeof model?.doStream === "function"
          ? () => model.doStream(providerParams)
          : doStream;
      const invokeDoGenerate =
        didStrip && typeof model?.doGenerate === "function"
          ? () => model.doGenerate(providerParams)
          : doGenerate;

      const providerOptions = params.providerOptions as
        | ToolCallMiddlewareProviderOptions
        | undefined;
      if (resolveMiddlewareBypass({ activation, model, providerOptions })) {
        resetDebugSummary(providerOptions?.toolCallMiddleware?.debugSummary);
        return invokeDoStream();
      }

      return wrapStreamHandler({
        protocol: resolvedProtocol,
        doStream: invokeDoStream,
        doGenerate: invokeDoGenerate,
        params,
      });
    },
    wrapGenerate: ({ doGenerate, params, model }) => {
      const providerParams = stripToolCallMiddlewareProviderOptions(params);
      const didStrip = providerParams !== params;
      const invokeDoGenerate =
        didStrip && typeof model?.doGenerate === "function"
          ? () => model.doGenerate(providerParams)
          : doGenerate;

      const providerOptions = params.providerOptions as
        | ToolCallMiddlewareProviderOptions
        | undefined;
      if (resolveMiddlewareBypass({ activation, model, providerOptions })) {
        resetDebugSummary(providerOptions?.toolCallMiddleware?.debugSummary);
        return invokeDoGenerate();
      }

      return wrapGenerateHandler({
        protocol: resolvedProtocol,
        doGenerate: invokeDoGenerate,
        params,
      });
    },
    transformParams: async ({
      params,
      model,
    }): Promise<LanguageModelV4CallOptions> =>
      transformParams({
        protocol: resolvedProtocol,
        promptStrategy,
        historyStrategy,
        activation,
        model,
        params,
      }) as LanguageModelV4CallOptions,
  };
}
