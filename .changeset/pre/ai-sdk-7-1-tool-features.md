---
"@ai-sdk-tool/parser": minor
---

AI SDK 7.1 tool features (`toolSearch()` / `deferLoading`, `@ai-sdk/code-mode`):

- `yamlXmlProtocol`: generated text whose values contain markup-looking text (`a < b`, `"</"`, `<?php` without `?>`, `<!b`) no longer loses the tool call. The closing-tag scanner jumped from such a `<` to the next `>`, which could be the one of `</toolName>`; it now treats a `<` followed by another `<` before its `>` as text, and stays linear on long runs of `<`. Streaming was unaffected.
- `morphXmlProtocol` (and `rxml`'s `escapeInvalidLt` heuristic): a `<` only counts as markup when it forms a complete tag (`<name …>` with no `<` before its `>`, `</name>`, `<!--…-->`, `<![CDATA[…]]>`, `<!DECL`, `<?…?>`). Code such as `if (a <b)`, `"</"`, `'<?php'` or `<!b` in a string argument is now kept exactly instead of being truncated or corrupted by tag balancing. Tag names follow what the formatter writes, so property and tool names with `.` or letters outside ASCII (`user.id`, `café`, `도시`, `files.read`) round-trip too, with string values kept exactly. `yamlXmlProtocol` also finds such tool names in generated text now (streaming already did).
- `glm5Protocol({ surfaceUndeclaredToolCalls: true })`: emit a closed, well-formed tagged call naming a tool that is not offered (schema-less arguments) so the AI SDK reports `NoSuchToolError` and the model can recover. Off by default; unknown tool names keep failing closed, as do prototype-sensitive names, nested calls and calls that only parse after a repair (a missing `</arg_key>` or `</arg_value>`, a JSON arguments body).
- Tool-enabled responses whose raw model output has no text, tool call, tool result or file (typically reasoning only) are flagged with an `other` warning on generate results and `providerMetadata.toolCallMiddleware.emptyResponse` on generate and stream results. `onError` is not used for this, and calls dropped by the parser are not counted.
