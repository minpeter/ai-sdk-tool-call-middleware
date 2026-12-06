---
"@ai-sdk-tool/parser": minor
---

Harden text tool-call parsing, schema coercion, and streaming performance across all protocols based on 73-model × 10-protocol × 6-scenario live evaluation:

- **Union & XML schema coercion (`schema-coerce`, `rxml`)**:
  - Support `anyOf` / `oneOf` / `allOf` union branches in both `schema-coerce` and `rxml` container/item introspection (including nested restricted string enums/consts, union-of-arrays item decoding, and cyclic nullable union guards).
  - Coerce empty XML tags (`""`) to `{}` for non-nullable unconstrained object schemas, decode fully XML-escaped JSON only when raw JSON/RJSON parsing fails (preserving the `2c8f21f4` raw-JSON entity contract), and add concise `null`-literal guidance to XML prompts (`morph-xml`, `k-exaone-2`, `sijawara`).
  - Keep nested markup inside XML children raw until schema-driven coercion reaches an object/array/union target so HTML inside string properties and string arrays is preserved verbatim (behavior change: unconstrained `{ type: "object" }` without `properties` keeps nested XML child text raw rather than recursively splitting it).
- **Qwen3-Coder / K-EXAONE-2**:
  - Support echoed parameter close tags (`</parameter=NAME>` / `</parameter=parameter>`), wrapperless `<function><name>...</name>` calls (including whitespace after `<`), and stray trailing quotes on shorthand parameter names with generate/stream parity.
  - Mask parameter bodies per call so literal `<tool_call>` / `</tool_call>` inside values stay protected while stray `</parameter>` across calls cannot swallow the next tool call.
  - Eliminate quadratic streaming rescans (`noBoundaryBuffers` skip + `prototype-sensitive-keys` fast-path) and `O(N²)` trailing-whitespace / regex backtracking in partial progress holdback.
- **Morph-XML**:
  - Shield literal `</toolName>` inside top-level strict-string properties per call in both generate and stream (including whitespace after `/`, sibling properties, and immediate mid-stream release when a new call opener or bare top-level prose arrives).
- **GLM-5**:
  - Support leading whitespace/newlines before tool names (`<tool_call>\nNAME\n<arg_key>...`) and stray `</arg_key>` recovery in both generate and stream.
  - Enforce an explicit linear JSON nesting depth limit (`> 256`) before recursive RJSON parsing via shared `exceedsToolCallJsonNestingDepth`.
- **Hermes**:
  - Advance past orphaned `<tool_call>` openers with redaction of prototype-sensitive orphans, add an `indexOf(endTag)` boundary fast-path, and coalesce streaming progress timers to a single pending timer cleared on close/finish/flush.
- **Security & maintainability**:
  - Converge multi-layer JSON Unicode + XML entity escape decoding (`\u005cu0026#x5f;`) up to 16 passes with residual escape bailout so prototype-sensitive key detection stays fast and fail-closed.
  - Prune dead and cold legacy parser heuristics verified by V8 coverage and full test/live regression suites.
