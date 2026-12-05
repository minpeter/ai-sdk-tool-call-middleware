import { describe, expect, it } from "vitest";
import { z } from "zod";

import { parse } from "../../../rxml/parse";

describe("html related", () => {
  it("preserves raw HTML doctype content inside string-typed field", () => {
    const xml = `
<file_write>
  <path>
    test.html
  </path>

  <content>
    <!DOCTYPE html>
    <html>
    <head>
      <title>Test HTML</title>
    </head>
    <body>
      <h1>This is a test HTML file.</h1>
      <p>Hello, world!</p>
    </body>
    </html>
  </content>
</file_write>
`;

    const schema = z.toJSONSchema(
      z.object({
        path: z.string(),
        content: z.string(),
      })
    );

    const result = parse(xml, schema) as { path: string; content: string };

    expect(result.path.trim()).toBe("test.html");
    expect(result.content).toContain("<!DOCTYPE html>");
    expect(result.content).toContain("<h1>This is a test HTML file.</h1>");
  });

  it("keeps escaped HTML entities within content field as written", () => {
    const xml = `
<file_write><path>test.html</path><content>&lt;!DOCTYPE html&gt;
&lt;html&gt;
&lt;head&gt;
&lt;title&gt;Test Page&lt;/title&gt;
&lt;/head&gt;
&lt;body&gt;
&lt;h1&gt;Hello, world!&lt;/h1&gt;
&lt;/body&gt;
&lt;/html&gt;</content></file_write>
`;

    const schema = z.toJSONSchema(
      z.object({
        path: z.string(),
        content: z.string(),
      })
    );

    const result = parse(xml, schema) as { path: string; content: string };

    expect(result.path).toBe("test.html");
    // Values arrive exactly as the model wrote them: entities are not decoded.
    expect(result.content).toContain("&lt;!DOCTYPE html&gt;");
    expect(result.content).toContain("&lt;title&gt;Test Page&lt;/title&gt;");
    expect(result.content).toContain("&lt;h1&gt;Hello, world!&lt;/h1&gt;");
  });
});
