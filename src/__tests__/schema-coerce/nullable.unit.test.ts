import { describe, expect, it } from "vitest";
import { coerceBySchema } from "../../schema-coerce";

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
