import { describe, expect, it } from "vitest";
import { coerceBySchema, schemaAllowsNull } from "../../schema-coerce";
import { isStringOrNullableStringSchema } from "../../schema-coerce/nullable";

// zod `.nullable()` emits `anyOf: [<branch>, { type: "null" }]`.
const nullable = (branch: Record<string, unknown>) => ({
  anyOf: [branch, { type: "null" }],
});

describe("coerceBySchema with nullable schemas", () => {
  it.each([
    ["string", nullable({ type: "string" })],
    ["number", nullable({ type: "number" })],
    ["array", nullable({ type: "array", items: { type: "string" } })],
    ["object", nullable({ type: "object", properties: {} })],
    ["type array", { type: ["integer", "null"] }],
    ["nullable: true", { type: "number", nullable: true }],
  ])("reads a literal null as null for a nullable %s", (_name, schema) => {
    expect(coerceBySchema("null", schema)).toBeNull();
    expect(coerceBySchema("\n null \n", schema)).toBeNull();
    expect(coerceBySchema(null, schema)).toBeNull();
  });

  it("reads an empty value as null only when no string branch can hold it", () => {
    expect(coerceBySchema("", nullable({ type: "number" }))).toBeNull();
    expect(coerceBySchema("", nullable({ type: "array" }))).toBeNull();
    expect(coerceBySchema("", nullable({ type: "string" }))).toBe("");
    expect(coerceBySchema("", { type: ["string", "null"] })).toBe("");
  });

  it("coerces a non-null value with the nullable branch", () => {
    expect(coerceBySchema("5", nullable({ type: "number" }))).toBe(5);
    expect(coerceBySchema("true", nullable({ type: "boolean" }))).toBe(true);
    expect(
      coerceBySchema(
        '["a","b"]',
        nullable({ type: "array", items: { type: "string" } })
      )
    ).toEqual(["a", "b"]);
    expect(coerceBySchema("text", nullable({ type: "string" }))).toBe("text");
  });

  it("leaves `null` text alone when the schema does not allow null", () => {
    expect(coerceBySchema("null", { type: "string" })).toBe("null");
  });
});

describe("nullable schema shapes", () => {
  it.each([
    ["const: null", { anyOf: [{ type: "number" }, { const: null }] }],
    ["enum: [null]", { anyOf: [{ type: "number" }, { enum: [null] }] }],
    ["oneOf", { oneOf: [{ type: "number" }, { type: "null" }] }],
  ])("recognizes a null branch written as %s", (_name, schema) => {
    expect(coerceBySchema("null", schema)).toBeNull();
    expect(coerceBySchema("5", schema)).toBe(5);
  });

  it("does not treat a type-less numeric enum as able to hold an empty string", () => {
    const schema = { anyOf: [{ enum: [1, 2] }, { type: "null" }] };
    expect(coerceBySchema("", schema)).toBeNull();
    expect(
      coerceBySchema("", { anyOf: [{ enum: ["a", ""] }, { type: "null" }] })
    ).toBe("");
    // Non-string schemas wrapped in `allOf` or combining `type` + `anyOf`
    // must coerce empty strings to `null` rather than leaving `""`.
    expect(
      coerceBySchema("", {
        anyOf: [
          { type: "null" },
          { allOf: [{ type: "number" }, { minimum: 0 }] },
        ],
      })
    ).toBeNull();
    expect(
      coerceBySchema("", {
        anyOf: [
          { type: "null" },
          { type: "number", anyOf: [{ minimum: 0 }, { maximum: -10 }] },
        ],
      })
    ).toBeNull();
    expect(
      coerceBySchema("", {
        anyOf: [
          { type: "null" },
          {
            type: "object",
            properties: { a: { type: "number" } },
            anyOf: [{ required: ["a"] }],
          },
        ],
      })
    ).toBeNull();
  });

  it("does not stack-overflow on cyclic nullable schemas", () => {
    const circ: Record<string, unknown> = { anyOf: [{ type: "null" }] };
    (circ.anyOf as unknown[]).push(circ);
    expect(coerceBySchema("", circ)).toBeNull();
    expect(coerceBySchema("hello", circ)).toBe("hello");
  });

  it("handles boolean false, not:string, and conflicting type+enum in nullable unions", () => {
    expect(coerceBySchema("", { anyOf: [{ type: "null" }, false] })).toBeNull();
    expect(
      coerceBySchema("", {
        anyOf: [{ type: "null" }, { allOf: [{ jsonSchema: false }] }],
      })
    ).toBeNull();
    expect(
      coerceBySchema("", {
        anyOf: [{ type: "null" }, { not: { type: "string" } }],
      })
    ).toBeNull();
    expect(
      coerceBySchema("", {
        anyOf: [{ type: "null" }, { type: "number", enum: ["1", 1] }],
      })
    ).toBeNull();
  });

  it("stops unwrapping nullable branches at non-nullable intermediate schemas", () => {
    const numberSchema = {
      anyOf: [
        { type: "null" },
        {
          type: "number",
          anyOf: [{ type: "string" }, { type: "null" }],
        },
      ],
    };
    expect(coerceBySchema("42", numberSchema)).toBe(42);
    expect(coerceBySchema("null", numberSchema)).toBeNull();

    const enumSchema = {
      anyOf: [
        { type: "null" },
        {
          type: "string",
          enum: ["in progress", "done"],
          anyOf: [{ type: "string" }, { type: "null" }],
        },
      ],
    };
    expect(coerceBySchema("in\n  progress", enumSchema)).toBe("in progress");
    expect(coerceBySchema("null", enumSchema)).toBeNull();
  });
});

describe("schemaAllowsNull", () => {
  it.each([
    [{ type: "number", nullable: true }, true],
    [{ const: null }, true],
    [{ enum: ["a", null] }, true],
    [{ anyOf: [{ type: "string" }, { type: "null" }] }, true],
    [{ allOf: [{ type: ["string", "null"] }, { nullable: true }] }, true],
    [{ type: "object" }, false],
    [{ enum: ["a"] }, false],
    // Keywords are conjunctive: every one present must admit null.
    [{ type: "string", anyOf: [{ type: "string" }, { type: "null" }] }, false],
    [
      {
        anyOf: [{ type: "null" }, { type: "string" }],
        oneOf: [{ type: "string" }, { type: "number" }],
      },
      false,
    ],
    [{ allOf: [{ nullable: true }], anyOf: [{ type: "null" }] }, true],
    [{ allOf: [{ type: "null" }, { type: "string" }] }, false],
    [{ properties: { a: { type: "string" } } }, false],
    [{ type: ["string", "null"], allOf: [{ description: "label" }] }, true],
    [{ anyOf: [{ not: { type: "null" } }] }, false],
    [{ not: { type: "string" } }, true],
    [{ type: ["string", "null"], not: { type: "null" } }, false],
  ])("%j -> %s", (schema, expected) => {
    expect(schemaAllowsNull(schema)).toBe(expected);
  });
});

describe("isStringOrNullableStringSchema", () => {
  it.each([
    [{ anyOf: [{ type: "string" }, false] }, true],
    [{ anyOf: [{ type: "string" }, { jsonSchema: false }] }, true],
    [{ oneOf: [{ type: "string" }, { type: "null" }, false] }, true],
    [{ anyOf: [false, { type: "null" }] }, false],
    [{ anyOf: [false] }, false],
    [{ anyOf: [{ type: "string" }, { type: "number" }, false] }, false],
  ])("%j -> %s", (schema, expected) => {
    expect(isStringOrNullableStringSchema(schema)).toBe(expected);
  });
});
