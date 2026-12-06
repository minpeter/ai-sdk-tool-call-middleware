---
"@ai-sdk-tool/parser": patch
---

Decode XML text entities (`&lt;`, `&gt;`, `&amp;`) inside string values of inline JSON container elements in `rxml` / `morph-xml` when the JSON element uses angle-bracket escaping (`&lt;` or `&gt;`) with no bare `<` or bare `&`. Raw JSON (including HTML/CDATA/bare `&` and literal `&amp;`/`&quot;`/`&#...;` without angle escaping) and object keys remain untouched.
