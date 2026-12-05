---
"@ai-sdk-tool/parser": minor
---

Parser fixes found by live tests against real models (8 Morph models across every text middleware, in a pi-style coding-agent loop and in multi-tool workflows).

- **Values arrive exactly as the model wrote them, in every protocol.** morph-xml, sijawara, qwen3coder, ui-tars and k-exaone-2 no longer decode XML entities in values (glm5, yaml-xml and hermes already kept them), so code such as `replace(/&/g, "&amp;")` is no longer altered. `<![CDATA[…]]>` sections are unwrapped. Behavior change: if you relied on entity decoding, values now arrive with the entities.
- **History round-trips.** The converted-text history and prompt input examples write values raw and use CDATA only when a value would otherwise break parsing, so every protocol reads its own history back as the exact input. This covers null, `[]`, `{}`, arrays of objects and strings with markup. yaml-xml no longer turns past calls into `{}`. qwen3coder/ui-tars history uses the native `<function=name>` form, and k-exaone-2 history keeps the template's native bytes.
- **Nullable fields.** A literal `null` for a nullable field is `null` (110 failed live runs before), and non-null values of `anyOf: [X, { type: "null" }]` are coerced as X (`"5"` becomes `5`).
- **Truncated output.** A call cut off inside an argument value is no longer executed, in generate or stream; before, some protocols ran the half-written call. A call missing only its closing tag is still emitted. Dropped calls report `unfinished-tool-call` through `onError`.
- **Generate and stream agree.** The same raw text now gives the same calls in both modes across many malformed cases: stray qwen3coder tags between calls, hermes JSON recovery, and truncation in morph-xml, yaml-xml and glm5.
- **morph-xml:**
  - JSON inside an array/object parameter is read as JSON.
  - Array items in any single wrapper element (`<edit>`, `<object>`) are read.
  - Repairs no longer invent closing tags from code.
- **qwen3coder / ui-tars / k-exaone-2:** string parameters keep their whitespace except one layout newline after the opening tag and one before the closing tag.
- **yaml-xml:** the tool's own tags inside values (quoted, block scalars, comments) no longer end the call.
- **glm5:**
  - String values are kept exactly by default. Behavior change: pass `stringBoundaryNormalization: "layout"` for the previous trimming.
  - A value mistakenly closed with `</arg_key>` before the next key is recovered.
