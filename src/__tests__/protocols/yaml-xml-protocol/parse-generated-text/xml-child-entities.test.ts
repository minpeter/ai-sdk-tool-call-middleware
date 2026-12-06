import { describe, expect, it } from "vitest";
import { coerceBySchema } from "../../../../schema-coerce";

describe("XML-child coercion decodes only fully escaped values", () => {
  it("XML children inside an object-typed value", () => {
    const schema = {
      type: "object",
      properties: { a: { type: "string" }, b: { type: "string" } },
    };
    expect(
      coerceBySchema("<a>x &lt; y</a>\n<b>p & q &amp;</b>", schema)
    ).toEqual({ a: "x < y", b: "p & q &amp;" });
  });
});
