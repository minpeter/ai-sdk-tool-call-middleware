---
"@ai-sdk-tool/parser": patch
---

`sijawaraDetailedXmlToolMiddleware` and `sijawaraConciseXmlToolMiddleware`: the prompts now show values inline (`<location>San Francisco</location>`) and say that everything between the tags is part of the value. They used to show each value on its own indented line, and because morph-xml keeps string values exactly, models sent that padding as data (`"\n    /etc/hosts\n  "`).
