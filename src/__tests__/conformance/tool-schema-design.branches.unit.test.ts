import type {
  LanguageModelV4FunctionTool,
  LanguageModelV4GenerateResult,
  LanguageModelV4StreamPart,
} from "@ai-sdk/provider";
import { describe, expect, it, vi } from "vitest";
import {
  hermesSystemPromptTemplate,
  jsonSchemaToPythonType,
  renderToolDefinition,
} from "../../core/prompts/hermes-prompt";
import { morphXmlSystemPromptTemplate } from "../../core/prompts/morph-xml-prompt";
import { yamlXmlSystemPromptTemplate } from "../../core/prompts/yaml-xml-prompt";
import { hermesProtocol } from "../../core/protocols/hermes/protocol";
import {
  decodeNullSentinels,
  validateCoercedToolCallPart,
  validateToolCallArguments,
} from "../../core/utils/coercion/tool-call-validator";
import {
  detectExternalSchemaRefs,
  fingerprintToolDefinition,
  neutralizePromptTagBreakout,
  sanitizeSchemaMetadataStrings,
  stripControlAndBidiSequences,
} from "../../core/utils/security/untrusted-tool-metadata";
import { encodeOriginalTools } from "../../core/utils/transport/provider-options";
import { compileToolSchema } from "../../core/utils/transport/tool-schema-contract";
import { wrapGenerate } from "../../generate-handler";
import {
  isExternalSchemaRef,
  resolveLocalJsonPointer,
  resolveSchemaRef,
} from "../../schema-coerce";
import {
  canonicalizeJsonValue,
  canonicalJsonStringify,
  compareCodePoints,
  neutralizeJsonProtocolTagBreakout,
} from "../../shared/canonical-json";
import { wrapStream } from "../../stream-handler";

function makeBaseResult(text: string): LanguageModelV4GenerateResult {
  return {
    content: [{ type: "text", text }],
    finishReason: { unified: "stop", raw: "stop" },
    usage: {
      inputTokens: {
        total: 10,
        noCache: 10,
        cacheRead: 0,
        cacheWrite: 0,
      },
      outputTokens: {
        total: 5,
        text: 5,
        reasoning: 0,
      },
    },
    warnings: [],
  };
}

describe("ref-resolver branch coverage", () => {
  it("resolves root pointers, escaped tokens, arrays, and rejects unsafe or out-of-bounds pointers", () => {
    const root = {
      $defs: {
        "a/b~c": { type: "string" },
        Item: { type: "number" },
      },
      anyOf: [{ type: "string" }, { type: "boolean" }],
    };

    expect(resolveLocalJsonPointer(root, "#")).toBe(root);
    expect(resolveLocalJsonPointer(root, "#/$defs/a~1b~0c")).toEqual({
      type: "string",
    });
    expect(resolveLocalJsonPointer(root, "#/anyOf/1")).toEqual({
      type: "boolean",
    });
    expect(resolveLocalJsonPointer(root, "#/anyOf/-1")).toBeUndefined();
    expect(resolveLocalJsonPointer(root, "#/anyOf/99")).toBeUndefined();
    expect(resolveLocalJsonPointer(root, "#/anyOf/notAnInt")).toBeUndefined();
    expect(resolveLocalJsonPointer(root, "#/__proto__")).toBeUndefined();
    expect(resolveLocalJsonPointer(root, "#/constructor")).toBeUndefined();
    expect(resolveLocalJsonPointer(root, "#/prototype")).toBeUndefined();
    expect(resolveLocalJsonPointer(root, "#/$defs/Missing")).toBeUndefined();
    expect(
      resolveLocalJsonPointer(root, "https://example.com/a.json")
    ).toBeUndefined();
    expect(resolveLocalJsonPointer(null, "#/anyOf/0")).toBeUndefined();
    expect(resolveLocalJsonPointer("primitive", "#/a")).toBeUndefined();
  });

  it("handles missing rootSchema, Draft 2020-12 siblings, boolean targets, cycles, external refs, and hop limits", () => {
    expect(resolveSchemaRef({ $ref: "#/$defs/A" }, undefined)).toBeUndefined();
    expect(resolveSchemaRef(true, {})).toBe(true);
    expect(resolveSchemaRef("not-a-schema", {})).toBe("not-a-schema");

    const siblingRoot = {
      $defs: {
        Base: { type: "integer", minimum: 0 },
        Allow: true,
        Deny: false,
        CycleA: { $ref: "#/$defs/CycleB" },
        CycleB: { $ref: "#/$defs/CycleA" },
      },
    };

    expect(
      resolveSchemaRef(
        { $ref: "#/$defs/Base", description: "override", maximum: 10 },
        siblingRoot
      )
    ).toEqual({
      type: "integer",
      minimum: 0,
      description: "override",
      maximum: 10,
    });
    expect(resolveSchemaRef({ $ref: "#/$defs/Allow" }, siblingRoot)).toBe(true);
    expect(resolveSchemaRef({ $ref: "#/$defs/Deny" }, siblingRoot)).toBe(false);
    expect(
      resolveSchemaRef({ $ref: "#/$defs/CycleA" }, siblingRoot)
    ).toBeUndefined();
    expect(
      resolveSchemaRef({ $ref: "#/$defs/DoesNotExist" }, siblingRoot)
    ).toBeUndefined();
    expect(
      resolveSchemaRef(
        { $ref: "https://evil.example/schema.json" },
        siblingRoot
      )
    ).toBeUndefined();

    // Build a 20-hop $ref chain exceeding MAX_REF_HOPS (16)
    const chainDefs: Record<string, unknown> = {
      H20: { type: "string" },
    };
    for (let i = 0; i < 20; i += 1) {
      chainDefs[`H${i}`] = { $ref: `#/$defs/H${i + 1}` };
    }
    expect(
      resolveSchemaRef({ $ref: "#/$defs/H0" }, { $defs: chainDefs })
    ).toBeUndefined();

    expect(isExternalSchemaRef("")).toBe(true);
    expect(isExternalSchemaRef("#/local")).toBe(false);
    expect(isExternalSchemaRef("#")).toBe(false);
    expect(isExternalSchemaRef("file:///etc/passwd")).toBe(true);
  });
});

describe("canonical-json branch coverage", () => {
  it("compares BMP, non-BMP surrogate pairs, prefix strings, and equal strings deterministically", () => {
    expect(compareCodePoints("abc", "abc")).toBe(0);
    expect(compareCodePoints("a", "ab")).toBeLessThan(0);
    expect(compareCodePoints("ab", "a")).toBeGreaterThan(0);
    expect(compareCodePoints("\uE000", "\u{1F600}")).toBeLessThan(0);
    expect(compareCodePoints("\u{1F600}", "\uE000")).toBeGreaterThan(0);
  });

  it("canonicalizes toJSON objects, omits keys/undefined/functions, rejects cycles & excessive depth, and neutralizes tags", () => {
    const withToJson = {
      toJSON: () => ({ b: 2, a: 1 }),
    };
    expect(canonicalJsonStringify(withToJson)).toBe('{"a":1,"b":2}');
    expect(canonicalJsonStringify(undefined)).toBe("null");
    expect(
      canonicalizeJsonValue(
        {
          keep: "yes",
          drop: "no",
          undef: undefined,
          fn: () => 1,
          sym: Symbol("s"),
        },
        { omitKeys: new Set(["drop"]) }
      )
    ).toEqual({ keep: "yes" });

    const cyclicObj: Record<string, unknown> = {};
    cyclicObj.self = cyclicObj;
    expect(() => canonicalizeJsonValue(cyclicObj)).toThrow(TypeError);

    const cyclicArr: unknown[] = [];
    cyclicArr.push(cyclicArr);
    expect(() => canonicalizeJsonValue(cyclicArr)).toThrow(TypeError);

    let deep: Record<string, unknown> = { leaf: true };
    for (let i = 0; i < 260; i += 1) {
      deep = { next: deep };
    }
    expect(() => canonicalizeJsonValue(deep)).toThrow(RangeError);

    expect(neutralizeJsonProtocolTagBreakout('{"clean":true}')).toBe(
      '{"clean":true}'
    );
    expect(
      neutralizeJsonProtocolTagBreakout(
        '{"s":"<!-- <rules> <arg_key> </tools> -->"}'
      )
    ).toBe(
      '{"s":"\\u003c!-- \\u003crules> \\u003carg_key> \\u003c/tools> --\\u003e"}'
    );
  });
});

describe("tool-call-validator & primitives branch coverage", () => {
  it("validates string formats, code-point lengths, and number bounds", () => {
    const formatSchema = {
      type: "object",
      properties: {
        dateOk: { type: "string", format: "date" },
        dateBadLeap: { type: "string", format: "date" },
        dateBadSyntax: { type: "string", format: "date" },
        timeOk: { type: "string", format: "time" },
        timeBad: { type: "string", format: "time" },
        dtOk: { type: "string", format: "date-time" },
        dtBadCal: { type: "string", format: "date-time" },
        uuidOk: { type: "string", format: "uuid" },
        uuidBad: { type: "string", format: "uuid" },
        emailOk: { type: "string", format: "email" },
        emailTooLong: { type: "string", format: "email" },
        ipv4Ok: { type: "string", format: "ipv4" },
        ipv4Bad: { type: "string", format: "ipv4" },
        ipv6Ok: { type: "string", format: "ipv6" },
        ipv6Bad: { type: "string", format: "ipv6" },
        hostOk: { type: "string", format: "hostname" },
        hostBad: { type: "string", format: "hostname" },
        uriOk: { type: "string", format: "uri" },
        uriBad: { type: "string", format: "uri" },
        customFmt: { type: "string", format: "x-custom" },
        shortStr: { type: "string", maxLength: 2 },
        badPattern: { type: "string", pattern: "(a+)+$" },
      },
    };

    const result = validateToolCallArguments(
      {
        dateOk: "2024-02-29",
        dateBadLeap: "2025-02-29",
        dateBadSyntax: "2025/01/01",
        timeOk: "12:30:45Z",
        timeBad: "99:99:99",
        dtOk: "2024-02-29T12:00:00+09:00",
        dtBadCal: "2025-02-29T12:00:00Z",
        uuidOk: "550e8400-e29b-41d4-a716-446655440000",
        uuidBad: "not-a-uuid",
        emailOk: "alice@example.com",
        emailTooLong: `${"a".repeat(250)}@b.co`,
        ipv4Ok: "192.168.1.1",
        ipv4Bad: "999.1.1.1",
        ipv6Ok: "2001:db8::1",
        ipv6Bad: "not-ipv6",
        hostOk: "api.example.com",
        hostBad: "-bad-.example.com",
        uriOk: "https://example.com/path",
        uriBad: "not a uri",
        customFmt: "anything",
        shortStr: "😀😀😀",
        badPattern: "aaa",
      },
      formatSchema
    );

    expect(result.valid).toBe(false);
    const badPaths = new Set(result.issues.map((i) => `${i.path}:${i.code}`));
    expect(badPaths.has("$.dateBadLeap:INVALID_FORMAT")).toBe(true);
    expect(badPaths.has("$.dateBadSyntax:INVALID_FORMAT")).toBe(true);
    expect(badPaths.has("$.timeBad:INVALID_FORMAT")).toBe(true);
    expect(badPaths.has("$.dtBadCal:INVALID_FORMAT")).toBe(true);
    expect(badPaths.has("$.uuidBad:INVALID_FORMAT")).toBe(true);
    expect(badPaths.has("$.emailTooLong:INVALID_FORMAT")).toBe(true);
    expect(badPaths.has("$.ipv4Bad:INVALID_FORMAT")).toBe(true);
    expect(badPaths.has("$.ipv6Bad:INVALID_FORMAT")).toBe(true);
    expect(badPaths.has("$.hostBad:INVALID_FORMAT")).toBe(true);
    expect(badPaths.has("$.uriBad:INVALID_FORMAT")).toBe(true);
    expect(badPaths.has("$.shortStr:MAX_LENGTH")).toBe(true);
    expect(badPaths.has("$.badPattern:UNSAFE_OR_INVALID_PATTERN")).toBe(true);
    expect(badPaths.has("$.dateOk:INVALID_FORMAT")).toBe(false);
    expect(badPaths.has("$.customFmt:INVALID_FORMAT")).toBe(false);

    const numResult = validateToolCallArguments(
      {
        tooHigh: 20,
        notGt: 5,
        notLt: 10,
        badMult: 7,
        zeroDiv: 7,
        nanVal: Number.NaN,
      },
      {
        type: "object",
        properties: {
          tooHigh: { type: "number", maximum: 10 },
          notGt: { type: "number", exclusiveMinimum: 5 },
          notLt: { type: "number", exclusiveMaximum: 10 },
          badMult: { type: "number", multipleOf: 3 },
          zeroDiv: { type: "number", multipleOf: 0 },
          nanVal: { type: "number" },
        },
      }
    );
    const numCodes = new Set(numResult.issues.map((i) => i.code));
    expect(numCodes.has("MAXIMUM")).toBe(true);
    expect(numCodes.has("EXCLUSIVE_MINIMUM")).toBe(true);
    expect(numCodes.has("EXCLUSIVE_MAXIMUM")).toBe(true);
    expect(numCodes.has("MULTIPLE_OF")).toBe(true);
    expect(numCodes.has("TYPE_MISMATCH")).toBe(true);
  });

  it("validates arrays, tuples, objects, patternProperties, combinators, booleans, $ref, const, and maxDepth", () => {
    const complexSchema = {
      $defs: {
        TrueDef: true,
        FalseDef: false,
      },
      type: "object",
      minProperties: 1,
      maxProperties: 20,
      properties: {
        arrBounds: {
          type: "array",
          minItems: 2,
          maxItems: 3,
          items: { type: "integer" },
        },
        tuple: {
          type: "array",
          prefixItems: [{ type: "string" }, { type: "integer" }],
          items: false,
        },
        draft7Tuple: {
          type: "array",
          items: [{ type: "boolean" }],
        },
        mapObj: {
          type: "object",
          minProperties: 3,
          maxProperties: 1,
          patternProperties: {
            "^ok_": { type: "integer" },
            "(a+)+$": { type: "string" },
          },
          additionalProperties: { type: "boolean" },
        },
        combinatorAll: {
          allOf: [
            { type: "number", minimum: 5 },
            { type: "number", maximum: 10 },
          ],
        },
        combinatorAny: {
          anyOf: [{ type: "string" }, { type: "boolean" }],
        },
        combinatorOne: {
          oneOf: [
            { type: "number", minimum: 0 },
            { type: "number", maximum: 10 },
          ],
        },
        combinatorNot: {
          not: { const: { b: 2, a: 1 } },
        },
        constObj: { const: { a: 1, b: 2 } },
        allowRef: { $ref: "#/$defs/TrueDef" },
        denyRef: { $ref: "#/$defs/FalseDef" },
        brokenRef: { $ref: "#/$defs/Missing" },
        boolFalse: false,
        boolTrue: true,
        nullCheck: { type: "null" },
        unknownType: { type: "custom-type" },
      },
    };

    const payload = JSON.parse(
      JSON.stringify({
        arrBounds: [1],
        tuple: ["ok", 2, "extra"],
        draft7Tuple: ["not-bool"],
        mapObj: { ok_a: "bad", extra: "not-bool" },
        combinatorAll: 2,
        combinatorAny: 42,
        combinatorOne: 5,
        combinatorNot: { a: 1, b: 2 },
        constObj: { a: 1, b: 3 },
        allowRef: "anything",
        denyRef: "blocked",
        brokenRef: "x",
        boolFalse: 1,
        boolTrue: 1,
        nullCheck: [1, 2],
        unknownType: "ok",
      })
    );
    // Add an own __proto__ key via defineProperty to exercise FORBIDDEN_PROTOTYPE_KEY
    Object.defineProperty(payload, "__proto__", {
      value: 1,
      enumerable: true,
      configurable: true,
    });

    const res = validateToolCallArguments(payload, complexSchema);
    const codes = new Set(res.issues.map((i) => i.code));
    expect(codes.has("MIN_ITEMS")).toBe(true);
    expect(codes.has("ADDITIONAL_ITEMS_FORBIDDEN")).toBe(true);
    expect(codes.has("MIN_PROPERTIES")).toBe(true);
    expect(codes.has("MAX_PROPERTIES")).toBe(true);
    expect(codes.has("UNSAFE_OR_INVALID_PATTERN")).toBe(true);
    expect(codes.has("ANY_OF_MISMATCH")).toBe(true);
    expect(codes.has("ONE_OF_MISMATCH")).toBe(true);
    expect(codes.has("NOT_SCHEMA_MATCHED")).toBe(true);
    expect(codes.has("CONST_MISMATCH")).toBe(true);
    expect(codes.has("SCHEMA_FALSE")).toBe(true);
    expect(codes.has("UNRESOLVED_REF")).toBe(true);
    expect(codes.has("FORBIDDEN_PROTOTYPE_KEY")).toBe(true);

    // maxItems + deepJsonEqual object matching + null type mismatch message
    const maxArrRes = validateToolCallArguments([1, 2, 3], {
      type: "array",
      maxItems: 2,
    });
    expect(maxArrRes.issues.map((i) => i.code)).toContain("MAX_ITEMS");

    expect(
      validateToolCallArguments({ b: 2, a: 1 }, { const: { a: 1, b: 2 } }).valid
    ).toBe(true);
    expect(
      validateToolCallArguments(null, { type: "string" }).issues[0]?.message
    ).toContain("received null");
    expect(validateToolCallArguments(1, false).issues[0]?.code).toBe(
      "SCHEMA_FALSE"
    );
    expect(validateToolCallArguments(1, true).valid).toBe(true);
    expect(validateToolCallArguments(1, "invalid-schema").valid).toBe(true);

    // maxDepth exceeded
    const depthRes = validateToolCallArguments(
      { a: { b: { c: 1 } } },
      {
        type: "object",
        properties: {
          a: {
            type: "object",
            properties: {
              b: { type: "object", properties: { c: { type: "number" } } },
            },
          },
        },
      },
      { maxDepth: 2 }
    );
    expect(depthRes.issues.some((i) => i.code === "MAX_DEPTH_EXCEEDED")).toBe(
      true
    );
  });

  it("handles decodeNullSentinels edge cases without mutation", () => {
    const input = {
      a: null,
      b: "keep",
      nested: { x: "stay", y: null },
      items: "not-array",
    };
    const decoded = decodeNullSentinels(input, [
      "$",
      "a",
      "b",
      "missing.key",
      "nested.x",
      "nested.y",
      "items[].z",
    ]);
    expect(decoded).toEqual({
      b: "keep",
      nested: { x: "stay" },
      items: "not-array",
    });
    expect(input.a).toBeNull();
    expect(decodeNullSentinels(null, ["$.a"])).toBeNull();
  });

  it("covers validateCoercedToolCallPart off/providerExecuted/unknown/malformed JSON/object input branches", () => {
    const tools: LanguageModelV4FunctionTool[] = [
      {
        type: "function",
        name: "ping",
        inputSchema: {
          type: "object",
          properties: { count: { type: "integer", minimum: 1 } },
          required: ["count"],
        },
      },
    ];
    const errors: Array<{ msg: string; meta?: Record<string, unknown> }> = [];
    const onError = (msg: string, meta?: Record<string, unknown>) => {
      errors.push({ msg, meta });
    };

    const part = {
      type: "tool-call" as const,
      toolCallId: "tc-1",
      toolName: "ping",
      input: "{bad json",
    };

    expect(
      validateCoercedToolCallPart(part, tools, { mode: "off", onError })
    ).toBe(part);
    expect(
      validateCoercedToolCallPart({ ...part, providerExecuted: true }, tools, {
        mode: "reject",
        onError,
      })
    ).toEqual({ ...part, providerExecuted: true });
    expect(
      validateCoercedToolCallPart({ ...part, toolName: "unknown" }, tools, {
        mode: "reject",
        onError,
      })
    ).toEqual({ ...part, toolName: "unknown" });

    // Malformed JSON in warn vs reject
    expect(
      validateCoercedToolCallPart(part, tools, { mode: "warn", onError })
    ).toBe(part);
    expect(
      validateCoercedToolCallPart(part, tools, { mode: "reject", onError })
    ).toBeUndefined();

    // Non-string object input (cast) with single vs plural issues
    const objPart = {
      type: "tool-call" as const,
      toolCallId: "tc-2",
      toolName: "ping",
      input: { count: 0 } as unknown as string,
    };
    expect(
      validateCoercedToolCallPart(objPart, tools, { mode: "reject", onError })
    ).toBeUndefined();
    expect(errors.some((e) => e.msg.includes("1 issue)"))).toBe(true);
    expect(errors.some((e) => e.msg.includes("malformed JSON"))).toBe(true);
  });
});

describe("tool-schema-contract & profiles branch coverage", () => {
  it("compiles full tool definitions with dirty descriptions, duplicate/missing required, patternProperties, tuple items, and combinators", () => {
    const tool: LanguageModelV4FunctionTool & Record<string, unknown> = {
      type: "function",
      name: "complex_tool",
      description: "Clean \u001b[31mred\u001b[0m description",
      inputSchema: {
        $defs: {
          Tag: { type: "string" },
        },
        definitions: {
          Legacy: { type: "integer" },
        },
        type: "object",
        properties: {
          tags: {
            type: "array",
            prefixItems: [{ type: "string" }],
            items: [{ type: "number" }],
          },
          anyField: {
            anyOf: [{ type: "string" }, { type: "integer" }],
          },
          allField: {
            allOf: [{ type: "number", minimum: 1 }],
          },
          notField: {
            not: { type: "null" },
          },
          oneField: {
            oneOf: [{ type: "string" }, { type: "boolean" }],
          },
          nestedMap: {
            type: "object",
            additionalProperties: { type: "string" },
            patternProperties: {
              "^x_": { type: "integer" },
              "(a+)+$": { type: "string" },
            },
          },
        },
        required: ["tags", "tags", "undeclared_req"],
      },
    };

    const res = compileToolSchema(tool, "middleware.prompt.default", {
      sanitizeMetadata: false,
    });
    expect(res.ok).toBe(false); // due to unsafe patternProperties regex
    const codes = new Set(res.diagnostics.map((d) => d.code));
    expect(codes.has("UNTRUSTED_METADATA_CONTROL_CHARS")).toBe(true);
    expect(codes.has("DUPLICATE_REQUIRED_KEY")).toBe(true);
    expect(codes.has("REQUIRED_PROPERTY_MISSING_FROM_PROPERTIES")).toBe(true);
    expect(codes.has("UNSAFE_PATTERN_REGEX")).toBe(true);
    expect(res.fingerprint).toBe(fingerprintToolDefinition(tool));
  });

  it("handles Cohere combinator rejections, boolean subschemas, depth limits, and all null-sentinel widening forms", () => {
    const cohereRes = compileToolSchema(
      {
        type: "object",
        properties: {
          a: { oneOf: [{ type: "string" }, { type: "number" }] },
          b: { allOf: [{ type: "string" }] },
          c: { not: { type: "null" } },
          d: true as unknown as Record<string, unknown>,
        },
        required: ["a"],
      },
      "cohere.v2.chat.strict_tools"
    );
    expect(cohereRes.ok).toBe(false);
    const cohereCodes = new Set(cohereRes.diagnostics.map((d) => d.code));
    expect(cohereCodes.has("COMBINATOR_UNSUPPORTED")).toBe(true);
    expect(cohereCodes.has("BOOLEAN_SUBSCHEMA_UNSUPPORTED")).toBe(true);

    // Optional null-sentinel widening across anyOf, allOf, type array, untyped {}, and null-allowing enum/const/type
    const openaiRes = compileToolSchema(
      {
        type: "object",
        properties: {
          req: { type: "string" },
          optAnyOf: { anyOf: [{ type: "string" }, { type: "integer" }] },
          optAllOf: { allOf: [{ type: "number" }] },
          optTypedArr: { type: ["string", "integer"] },
          optUntyped: { description: "untyped field" },
          optEnum: { enum: ["a", "b"] },
        },
        required: ["req"],
      },
      "openai.responses.function.strict"
    );
    expect(openaiRes.ok).toBe(true);
    const props = openaiRes.wireSchema?.properties as Record<
      string,
      Record<string, unknown>
    >;
    expect(props.optAnyOf.anyOf).toHaveLength(3);
    expect(props.optAllOf.anyOf).toHaveLength(2);
    expect(props.optTypedArr.type).toEqual(["string", "integer", "null"]);
    expect(props.optUntyped.anyOf).toHaveLength(2);
    expect(props.optEnum.enum).toEqual(["a", "b", null]);

    // Optional nullable detection via type:"null", const:null, enum:[null], anyOf:[{type:"null"}]
    const nullableRes = compileToolSchema(
      {
        type: "object",
        properties: {
          req: { type: "string" },
          nType: { type: "null" },
          nConst: { const: null },
          nEnum: { enum: ["x", null] },
          nAnyOf: { anyOf: [{ type: "string" }, { type: "null" }] },
        },
        required: ["req"],
      },
      "openai.responses.function.strict"
    );
    expect(nullableRes.ok).toBe(false);
    expect(
      nullableRes.diagnostics.filter(
        (d) => d.code === "OPTIONAL_NULLABLE_STATE_COLLAPSE"
      ).length
    ).toBe(4);

    // Depth limit exceeded triggers both refScan truncation and compile guard
    let deep: Record<string, unknown> = { type: "string" };
    for (let i = 0; i < 70; i += 1) {
      deep = { type: "object", properties: { next: deep } };
    }
    const deepRes = compileToolSchema(deep, "middleware.prompt.default");
    expect(deepRes.ok).toBe(false);
    expect(
      deepRes.diagnostics.some(
        (d) => d.code === "SCHEMA_DEPTH_OR_SIZE_LIMIT_EXCEEDED"
      )
    ).toBe(true);

    // Non-object schema root is rejected with INVALID_SOURCE_SCHEMA (fail-closed)
    for (const invalidRoot of ["not-a-record", null, 42, ["array"]]) {
      const nonObjRes = compileToolSchema(
        invalidRoot as unknown as Record<string, unknown>,
        "middleware.prompt.default"
      );
      expect(nonObjRes.ok).toBe(false);
      expect(nonObjRes.wireSchema).toBeUndefined();
      expect(
        nonObjRes.diagnostics.some((d) => d.code === "INVALID_SOURCE_SCHEMA")
      ).toBe(true);
    }

    // Optional const must be wrapped in anyOf so null sentinel remains satisfiable
    const optConstRes = compileToolSchema(
      {
        type: "object",
        properties: {
          req: { type: "string" },
          ver: { type: "string", const: "v1" },
        },
        required: ["req"],
      },
      "openai.responses.function.strict"
    );
    expect(optConstRes.ok).toBe(true);
    const optConstProps = optConstRes.wireSchema?.properties as Record<
      string,
      Record<string, unknown>
    >;
    expect(optConstProps.ver).toEqual({
      anyOf: [{ const: "v1", type: "string" }, { type: "null" }],
    });
    expect(optConstRes.decoder({ req: "ok", ver: null })).toEqual({
      req: "ok",
    });

    // Schema-guided null-sentinel decoding handles $defs/$ref, unions, prefixItems, and dotted keys
    const guidedSchema = {
      $defs: {
        Filter: {
          type: "object",
          properties: {
            "nested.dot": { type: "string" },
            tag: { type: "string" },
          },
          required: [],
          additionalProperties: false,
        },
      },
      type: "object",
      properties: {
        "top.dot": { type: "string" },
        filter: { $ref: "#/$defs/Filter" },
        tuple: {
          type: "array",
          prefixItems: [
            {
              type: "object",
              properties: { opt: { type: "string" } },
              required: [],
              additionalProperties: false,
            },
          ],
        },
        choice: {
          oneOf: [
            {
              type: "object",
              properties: {
                kind: { const: "a" },
                opt: { type: "string" },
              },
              required: ["kind"],
              additionalProperties: false,
            },
            {
              type: "object",
              properties: {
                kind: { const: "b" },
                opt: { type: ["string", "null"] },
              },
              required: ["kind", "opt"],
              additionalProperties: false,
            },
          ],
        },
      },
      required: ["filter", "tuple", "choice"],
      additionalProperties: false,
    };
    const guided = compileToolSchema(
      guidedSchema,
      "openai.responses.function.strict"
    );
    expect(guided.ok).toBe(true);
    expect(
      guided.decoder({
        "top.dot": null,
        filter: { "nested.dot": null, tag: "v" },
        tuple: [{ opt: null }],
        choice: { kind: "a", opt: null },
      })
    ).toEqual({
      filter: { tag: "v" },
      tuple: [{}],
      choice: { kind: "a" },
    });
    expect(
      guided.decoder({
        "top.dot": "kept",
        filter: { "nested.dot": "x", tag: null },
        tuple: [{ opt: "y" }],
        choice: { kind: "b", opt: null },
      })
    ).toEqual({
      "top.dot": "kept",
      filter: { "nested.dot": "x" },
      tuple: [{ opt: "y" }],
      choice: { kind: "b", opt: null },
    });
  });
});

describe("prompt templates & untrusted-tool-metadata branch coverage", () => {
  it("covers morph-xml parameter summary branches (boolean/undefined schemas, tuples, formats, long enums, defaults, cycles, unresolved refs)", () => {
    const tools: LanguageModelV4FunctionTool[] = [
      {
        type: "function",
        name: "empty_tool",
        inputSchema: { type: "object", properties: {} },
      },
      {
        type: "function",
        name: "bool_true_tool",
        inputSchema: true as unknown as Record<string, unknown>,
      },
      {
        type: "function",
        name: "bool_false_tool",
        inputSchema: false as unknown as Record<string, unknown>,
      },
      {
        type: "function",
        name: "undef_tool",
        inputSchema: undefined as unknown as Record<string, unknown>,
      },
      {
        type: "function",
        name: "rich_tool",
        description: "Rich summary tool",
        inputSchema: {
          $defs: {
            Node: {
              type: "object",
              properties: { child: { $ref: "#/$defs/Node" } },
            },
          },
          type: "object",
          properties: {
            list: { type: "array", items: { type: "integer" } },
            tuple: {
              type: "array",
              items: [{ type: "string" }, { type: "boolean" }],
            },
            fmt: { type: "string", format: "date-time" },
            longEnum: { enum: ["v1", "v2", "v3", "v4", "v5", "v6", "v7"] },
            constVal: { const: "fixed" },
            defStr: { type: "string", default: "abc" },
            defNum: { type: "number", default: 3.14 },
            defBool: { type: "boolean", default: true },
            defNull: { type: ["string", "null"], default: null },
            defArr: { type: "array", default: [1, 2] },
            defObj: { type: "object", default: { k: 1 } },
            rec: { $ref: "#/$defs/Node" },
            broken: { $ref: "#/$defs/Nope" },
          },
        },
      },
    ];

    const prompt = morphXmlSystemPromptTemplate(tools);
    expect(prompt).toContain("empty_tool");
    expect(prompt).toContain("bool_true_tool");
    expect(prompt).toContain("bool_false_tool");
    expect(prompt).toContain("array<integer>");
    expect(prompt).toContain("array<string | boolean>");
    expect(prompt).toContain("string (date-time)");
    expect(prompt).toContain("... (7 total)");
    expect(prompt).toContain("constVal (string, optional)");
    expect(prompt).toContain('default: "abc"');
    expect(prompt).toContain("default: 3.14");
    expect(prompt).toContain("default: true");
    expect(prompt).toContain("default: null");
    expect(prompt).toContain("default: [1, 2]");
    expect(prompt).toContain('default: {"k":1}');
  });

  it("covers hermes jsonSchemaToPythonType and yaml-xml extra tool properties", () => {
    const root = {
      $defs: {
        Self: {
          type: "object",
          properties: { next: { $ref: "#/$defs/Self" } },
        },
        StrMap: { type: "object", additionalProperties: { type: "integer" } },
        NullType: { type: "null" },
        UnionType: { type: ["string", "null"] },
      },
    };
    expect(jsonSchemaToPythonType({ $ref: "#/$defs/NullType" }, root)).toBe(
      "None"
    );
    expect(jsonSchemaToPythonType({ $ref: "#/$defs/StrMap" }, root)).toBe(
      "dict[str, int]"
    );
    expect(jsonSchemaToPythonType({ $ref: "#/$defs/UnionType" }, root)).toBe(
      "Union[str,None]"
    );
    expect(jsonSchemaToPythonType({ type: "array" }, root)).toBe("list[Any]");
    expect(jsonSchemaToPythonType({ $ref: "#/$defs/Missing" }, root)).toBe(
      "Any"
    );
    expect(jsonSchemaToPythonType({}, root)).toBe("Any");

    const rendered = renderToolDefinition({
      type: "function",
      name: "no_props",
      inputSchema: { type: "object" },
    });
    expect(rendered).toContain('"name": "no_props"');
    expect(
      hermesSystemPromptTemplate([
        {
          type: "function",
          name: "no_props",
          inputSchema: { type: "object" },
        },
      ])
    ).toContain("<tools>");

    const yamlPrompt = yamlXmlSystemPromptTemplate(
      [
        {
          type: "function",
          name: "annotated_tool",
          inputSchema: { type: "object", properties: {} },
          annotations: { readOnlyHint: true },
          extraUndef: undefined,
        } as unknown as LanguageModelV4FunctionTool,
      ],
      false
    );
    expect(yamlPrompt).toContain('"annotations":{"readOnlyHint":true}');
    expect(yamlPrompt).not.toContain("literal block syntax");
  });

  it("covers circular objects and empty strings in untrusted-tool-metadata helpers", () => {
    expect(stripControlAndBidiSequences("")).toBe("");
    expect(neutralizePromptTagBreakout("clean prose")).toBe("clean prose");
    expect(neutralizePromptTagBreakout("a --> b <!-- c")).toBe(
      "a --&gt; b &lt;!-- c"
    );

    const cyclic: Record<string, unknown> = {
      description: "\u001b[31mhi\u001b[0m",
    };
    cyclic.self = cyclic;
    const sanitized = sanitizeSchemaMetadataStrings(cyclic);
    expect(sanitized.description).toBe("hi");
    expect(detectExternalSchemaRefs(cyclic)).toEqual({
      findings: [],
      truncated: false,
    });
  });
});

describe("generate-handler & stream-handler validation branch coverage", () => {
  it("validates forced toolChoice calls in wrapGenerate under reject mode", async () => {
    const onError = vi.fn();
    const tools: LanguageModelV4FunctionTool[] = [
      {
        type: "function",
        name: "create_user",
        inputSchema: {
          type: "object",
          properties: { age: { type: "integer", minimum: 18 } },
          required: ["age"],
        },
      },
    ];

    const rejected = await wrapGenerate({
      protocol: hermesProtocol(),
      doGenerate: async () =>
        makeBaseResult(
          JSON.stringify({ name: "create_user", arguments: { age: 5 } })
        ),
      params: {
        providerOptions: {
          toolCallMiddleware: {
            _internal: {
              originalTools: encodeOriginalTools(tools),
              toolChoice: { type: "tool", toolName: "create_user" },
            },
            validateToolCalls: "reject",
            onError,
          },
        },
      },
    });

    expect(rejected.content.filter((p) => p.type === "tool-call")).toHaveLength(
      0
    );
    expect(onError).toHaveBeenCalled();
  });

  it("rejects invalid streamed tool calls in wrapStream under reject mode", async () => {
    const onError = vi.fn();
    const tools: LanguageModelV4FunctionTool[] = [
      {
        type: "function",
        name: "create_user",
        inputSchema: {
          type: "object",
          properties: { age: { type: "integer", minimum: 18 } },
          required: ["age"],
        },
      },
    ];

    const parts: LanguageModelV4StreamPart[] = [
      { type: "stream-start", warnings: [] },
      {
        type: "text-delta",
        id: "t1",
        delta:
          '<tool_call>{"name":"create_user","arguments":{"age":5}}</tool_call>',
      },
      {
        type: "finish",
        finishReason: { unified: "stop", raw: "stop" },
        usage: {
          inputTokens: { total: 1, noCache: 1, cacheRead: 0, cacheWrite: 0 },
          outputTokens: { total: 1, text: 1, reasoning: 0 },
        },
      },
    ];

    const streamed = await wrapStream({
      protocol: hermesProtocol(),
      doStream: async () => ({
        stream: new ReadableStream<LanguageModelV4StreamPart>({
          start(controller) {
            for (const p of parts) {
              controller.enqueue(p);
            }
            controller.close();
          },
        }),
      }),
      doGenerate: async () => makeBaseResult(""),
      params: {
        providerOptions: {
          toolCallMiddleware: {
            _internal: {
              originalTools: encodeOriginalTools(tools),
            },
            validateToolCalls: "reject",
            onError,
          },
        },
      },
    });

    const collected: LanguageModelV4StreamPart[] = [];
    const reader = streamed.stream.getReader();
    while (true) {
      const next = await reader.read();
      if (next.done) {
        break;
      }
      collected.push(next.value);
    }

    expect(collected.filter((p) => p.type === "tool-call")).toHaveLength(0);
    // Rejected streamed calls must not leak orphaned tool-input-start/delta/end parts.
    expect(
      collected.filter(
        (p) =>
          p.type === "tool-input-start" ||
          p.type === "tool-input-delta" ||
          p.type === "tool-input-end"
      )
    ).toHaveLength(0);
    expect(onError).toHaveBeenCalled();
  });

  it("validates forced toolChoice calls in wrapStream under reject mode without leaking tool-input-* parts", async () => {
    const onError = vi.fn();
    const tools: LanguageModelV4FunctionTool[] = [
      {
        type: "function",
        name: "create_user",
        inputSchema: {
          type: "object",
          properties: { age: { type: "integer", minimum: 18 } },
          required: ["age"],
          additionalProperties: false,
        },
      },
    ];

    const rejected = await wrapStream({
      protocol: hermesProtocol(),
      doStream: async () => ({
        stream: new ReadableStream<LanguageModelV4StreamPart>({
          start(c) {
            c.close();
          },
        }),
      }),
      doGenerate: async () =>
        makeBaseResult(
          JSON.stringify({ name: "create_user", arguments: { age: 5 } })
        ),
      params: {
        providerOptions: {
          toolCallMiddleware: {
            _internal: {
              originalTools: encodeOriginalTools(tools),
              toolChoice: { type: "tool", toolName: "create_user" },
            },
            validateToolCalls: "reject",
            onError,
          },
        },
      },
    });

    const rejectedParts: LanguageModelV4StreamPart[] = [];
    const r1 = rejected.stream.getReader();
    while (true) {
      const next = await r1.read();
      if (next.done) {
        break;
      }
      rejectedParts.push(next.value);
    }

    expect(
      rejectedParts.filter(
        (p) =>
          p.type === "tool-call" ||
          p.type === "tool-input-start" ||
          p.type === "tool-input-delta" ||
          p.type === "tool-input-end"
      )
    ).toHaveLength(0);
    expect(onError).toHaveBeenCalled();

    // Valid forced toolChoice still emits tool-input-* and tool-call normally
    const accepted = await wrapStream({
      protocol: hermesProtocol(),
      doStream: async () => ({
        stream: new ReadableStream<LanguageModelV4StreamPart>({
          start(c) {
            c.close();
          },
        }),
      }),
      doGenerate: async () =>
        makeBaseResult(
          JSON.stringify({ name: "create_user", arguments: { age: 25 } })
        ),
      params: {
        providerOptions: {
          toolCallMiddleware: {
            _internal: {
              originalTools: encodeOriginalTools(tools),
              toolChoice: { type: "tool", toolName: "create_user" },
            },
            validateToolCalls: "reject",
            onError,
          },
        },
      },
    });

    const acceptedParts: LanguageModelV4StreamPart[] = [];
    const r2 = accepted.stream.getReader();
    while (true) {
      const next = await r2.read();
      if (next.done) {
        break;
      }
      acceptedParts.push(next.value);
    }
    expect(acceptedParts.map((p) => p.type)).toEqual(
      expect.arrayContaining([
        "tool-input-start",
        "tool-input-delta",
        "tool-input-end",
        "tool-call",
      ])
    );
  });

  it("validates Draft 2020-12 $ref siblings without overwriting target required/properties, strict IPv6, and $schema property preservation", () => {
    const refSiblingSchema = {
      $defs: {
        Base: {
          type: "object",
          properties: { a: { type: "string" } },
          required: ["a"],
        },
      },
      type: "object",
      properties: {
        item: {
          $ref: "#/$defs/Base",
          properties: { b: { type: "integer" } },
          required: ["b"],
        },
      },
      required: ["item"],
    };

    expect(
      validateToolCallArguments({ item: { a: "ok", b: 1 } }, refSiblingSchema)
        .valid
    ).toBe(true);
    // Missing target required field `a` must fail!
    expect(
      validateToolCallArguments({ item: { b: 1 } }, refSiblingSchema).valid
    ).toBe(false);
    // Missing sibling required field `b` must fail!
    expect(
      validateToolCallArguments({ item: { a: "ok" } }, refSiblingSchema).valid
    ).toBe(false);

    // resolveSchemaRef merges required and properties without clobbering target
    const resolved = resolveSchemaRef(
      refSiblingSchema.properties.item,
      refSiblingSchema
    ) as Record<string, unknown>;
    expect(resolved.required).toEqual(expect.arrayContaining(["a", "b"]));
    expect(Object.keys(resolved.properties as Record<string, unknown>)).toEqual(
      expect.arrayContaining(["a", "b"])
    );

    // Strict IPv6 validation
    const ipv6Schema = {
      type: "object",
      properties: { ip: { type: "string", format: "ipv6" } },
      required: ["ip"],
    };
    expect(
      validateToolCallArguments({ ip: "::ffff:1.2.3.4" }, ipv6Schema).valid
    ).toBe(true);
    expect(validateToolCallArguments({ ip: "::::" }, ipv6Schema).valid).toBe(
      false
    );
    expect(validateToolCallArguments({ ip: "1:2:3" }, ipv6Schema).valid).toBe(
      false
    );

    // omitKeys must strip top-level $schema meta keyword without dropping a property literally named "$schema"
    const canonical = canonicalizeJsonValue(
      {
        $schema: "https://json-schema.org/draft/2020-12/schema",
        type: "object",
        properties: {
          $schema: {
            $schema: "https://json-schema.org/draft/2020-12/schema",
            type: "string",
          },
        },
      },
      { omitKeys: new Set(["$schema"]) }
    );
    expect(canonical).toEqual({
      properties: {
        $schema: { type: "string" },
      },
      type: "object",
    });
  });
});
