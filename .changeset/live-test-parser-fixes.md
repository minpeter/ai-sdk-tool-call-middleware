---
"@ai-sdk-tool/parser": minor
---

Parser fixes found by live tests against real models (8 Morph models across every text middleware, in a pi-style coding-agent loop and in multi-tool workflows).

- **Values arrive as the model meant them.** morph-xml, sijawara, qwen3coder, ui-tars, k-exaone-2 and glm5 used to decode XML entities in every value (or, for glm5, never). They now decode a value only when the model evidently escaped all of it: the value has an entity and no bare `<` or `&`, as in `i &lt;= 10`. Code written raw, such as `replace(/&/g, "&amp;")`, is kept exactly. `<![CDATA[…]]>` sections are unwrapped and never decoded. The XML-child fallbacks (yaml-xml bodies and object values written as `<key>value</key>` lines) use the same rule; other hermes and yaml-xml values are kept as written. Whitespace handling is separate: the qwen3coder family still removes one layout newline at each end. Behavior change: a value with a literal entity and nothing else to show it is raw (`Tom &amp; Jerry`) is now decoded, and a mixed value such as `a &lt; b && c` is no longer decoded.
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
