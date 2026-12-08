---
"@ai-sdk-tool/parser": minor
---

Add structural integration for Vercel AI SDK provider model capability lookups (`<provider>ModelCapabilities(modelId)`):

- `createToolMiddleware({ ..., activation })`: opt-in `mode: "auto"` bypasses the middleware when resolved language capabilities explicitly declare native tool calling (`tools.usage === true`), activates when `tools.usage === false`, and falls back via `onUnknown` (`"activate"` by default) for unlisted, conditional, or `"unknown"` models.
- Per-call `providerOptions.toolCallMiddleware.mode` (`"auto" | "force" | "bypass"`) and `isMiddlewareBypassed(params)` for explicit overrides across custom and preconfigured middleware.
- Pure helpers `resolveLanguageModelCapabilities`, `supportsNativeToolCalling`, and `toToolResponseMediaCapabilities` (compatible with `@ai-sdk/provider@^4.0.0` peer floor with zero provider dependencies).
