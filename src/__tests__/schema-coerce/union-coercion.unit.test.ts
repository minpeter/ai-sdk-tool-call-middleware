import { describe, expect, it } from "vitest";
import { parse } from "../../rxml";
import { coerceBySchema } from "../../schema-coerce";

describe("schema-coerce: anyOf/oneOf union coercion", () => {
  const discriminatedUnionSchema = {
    anyOf: [
      {
        type: "object",
        properties: {
          kind: { const: "sql" },
          sql: { type: "string" },
        },
        required: ["kind", "sql"],
        additionalProperties: false,
      },
      {
        type: "object",
        properties: {
          kind: { const: "id" },
          id: { type: "integer" },
        },
        required: ["kind", "id"],
        additionalProperties: false,
      },
    ],
  };

  it("parses and coerces JSON-stringified objects matching a discriminated union branch", () => {
    const sqlStr = JSON.stringify({
      kind: "sql",
      sql: "SELECT id FROM users WHERE age >= 20 AND role <> 'guest'",
    });
    expect(coerceBySchema(sqlStr, discriminatedUnionSchema)).toEqual({
      kind: "sql",
      sql: "SELECT id FROM users WHERE age >= 20 AND role <> 'guest'",
    });

    const idStr = '{"kind":"id","id":"42"}';
    expect(coerceBySchema(idStr, discriminatedUnionSchema)).toEqual({
      kind: "id",
      id: 42,
    });
  });

  it("preserves raw strings when a union branch explicitly accepts that string", () => {
    const strOrObjSchema = {
      anyOf: [
        { type: "string" },
        {
          type: "object",
          properties: { a: { type: "number" } },
          required: ["a"],
        },
      ],
    };

    expect(coerceBySchema('{"a": 1}', strOrObjSchema)).toBe('{"a": 1}');
    expect(coerceBySchema({ a: "1" }, strOrObjSchema)).toEqual({ a: 1 });
  });

  it("does not reject patternProperties keys when additionalProperties is false", () => {
    const patternUnionSchema = {
      oneOf: [
        {
          type: "object",
          properties: { mode: { const: "kv" } },
          patternProperties: { "^x_": { type: "number" } },
          required: ["mode"],
          additionalProperties: false,
        },
        {
          type: "object",
          properties: { mode: { const: "other" } },
          required: ["mode"],
          additionalProperties: false,
        },
      ],
    };

    expect(
      coerceBySchema('{"mode":"kv","x_count":"7"}', patternUnionSchema)
    ).toEqual({ mode: "kv", x_count: 7 });
  });

  it("terminates safely on cyclic union schemas", () => {
    const cyclic: Record<string, unknown> = {};
    cyclic.anyOf = [
      cyclic,
      { type: "object", properties: { count: { type: "integer" } } },
    ];
    expect(coerceBySchema('{"count":"5"}', cyclic)).toEqual({ count: 5 });
  });

  it("coerces nested union object fields in RXML parse while preserving < and > in SQL strings", () => {
    const toolSchema = {
      type: "object",
      properties: {
        target: discriminatedUnionSchema,
        limit: { type: "integer" },
      },
      required: ["target", "limit"],
    };
    const xml =
      "<target><kind>sql</kind><sql>SELECT id FROM users WHERE age >= 20 AND role <> 'guest'</sql></target><limit>25</limit>";
    expect(parse(xml, toolSchema)).toEqual({
      target: {
        kind: "sql",
        sql: "SELECT id FROM users WHERE age >= 20 AND role <> 'guest'",
      },
      limit: 25,
    });
  });

  it("coerces empty strings to {} for non-nullable unconstrained objects and keeps required objects untouched", () => {
    expect(coerceBySchema("", { type: "object" })).toEqual({});
    expect(coerceBySchema("  \n ", { type: "object", properties: {} })).toEqual(
      {}
    );
    expect(
      coerceBySchema("", {
        type: "object",
        properties: { id: { type: "string" } },
        required: ["id"],
      })
    ).toBe("");
    expect(
      coerceBySchema("", {
        type: "object",
        minProperties: 1,
      })
    ).toBe("");
  });

  it("coerces multiline and nested XML children strings for objects, arrays, and unions", () => {
    const metaSchema = {
      type: "object",
      properties: {
        draft: { type: "boolean" },
        retries: { type: "integer" },
        extra: { type: "object" },
      },
      required: ["draft", "retries", "extra"],
    };
    expect(
      coerceBySchema(
        "<draft>false</draft>\n<extra>\n</extra>\n<retries>0</retries>",
        metaSchema
      )
    ).toEqual({ draft: false, retries: 0, extra: {} });

    expect(
      coerceBySchema(
        "<kind>\nsql\n</kind>\n<sql>\nSELECT id FROM users WHERE age >= 20 AND role <> 'guest'\n</sql>",
        discriminatedUnionSchema
      )
    ).toEqual({
      kind: "sql",
      sql: "SELECT id FROM users WHERE age >= 20 AND role <> 'guest'",
    });

    const filtersSchema = {
      type: "array",
      items: {
        type: "object",
        properties: {
          field: { type: "string" },
          op: { type: "string" },
          value: { type: "string" },
        },
        required: ["field", "op", "value"],
      },
    };
    expect(
      coerceBySchema(
        "<item>\n<field>\nactive\n</field>\n<op>\n=\n</op>\n<value>\ntrue\n</value>\n</item>\n<item>\n<field>\ntier\n</field>\n<op>\n!=\n</op>\n<value>\nfree\n</value>\n</item>",
        filtersSchema
      )
    ).toEqual([
      { field: "active", op: "=", value: "true" },
      { field: "tier", op: "!=", value: "free" },
    ]);
  });

  it("recovers fully XML-escaped JSON only when raw JSON parsing fails", () => {
    expect(
      coerceBySchema(
        "{&quot;kind&quot;:&quot;sql&quot;,&quot;sql&quot;:&quot;a &lt;&gt; b&quot;}",
        discriminatedUnionSchema
      )
    ).toEqual({ kind: "sql", sql: "a <> b" });
    expect(
      coerceBySchema(
        '{"kind":"sql","sql":"a &lt;&gt; b"}',
        discriminatedUnionSchema
      )
    ).toEqual({ kind: "sql", sql: "a &lt;&gt; b" });
  });
});
