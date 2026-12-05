---
"@ai-sdk-tool/parser": minor
---

AI SDK 7.1 tool features (`toolSearch()` / `deferLoading`, `@ai-sdk/code-mode`):

- `yamlXmlProtocol`: generated text with a bare `<` in a value (`a < b`) no longer loses the tool call. The closing-tag scanner treated the `<` as a tag and skipped past `</toolName>`; streaming was unaffected.
- `glm5Protocol({ surfaceUndeclaredToolCalls: true })`: emit a closed, well-formed call naming a tool that is not offered (schema-less arguments) so the AI SDK reports `NoSuchToolError` and the model can recover. Off by default; unknown tool names keep failing closed.
- Tool-enabled responses with neither text nor a tool call (typically reasoning only) are flagged: an `other` warning on generate results, `providerMetadata.toolCallMiddleware.emptyResponse` on generate and stream results, and an `onError` diagnostic.
