import { describe, expect, it } from "vitest";
import {
  buildEmptyTrailingStringTagProgressContent,
  findTrailingUnclosedStringTag,
  plainTextBodyFallback,
} from "../../../core/protocols/morph-xml/progress-analysis";

const OPTIONAL_MESSAGE_AND_OTHER_SCHEMA = {
  type: "object",
  properties: {
    message: { type: "string" },
    other: { type: "string" },
  },
};

const REQUIRED_MESSAGE_SCHEMA = {
  type: "object",
  properties: {
    message: { type: "string" },
  },
  required: ["message"],
};

const ADVERSARIAL_BUDGET_MS = 50;

function measureMs<T>(fn: () => T): { elapsedMs: number; result: T } {
  const start = performance.now();
  const result = fn();
  return { elapsedMs: performance.now() - start, result };
}

describe("morph-xml progress-analysis ReDoS guards", () => {
  it("preserves property tag detection and XML tag stripping semantics", () => {
    expect(
      plainTextBodyFallback("<other />", OPTIONAL_MESSAGE_AND_OTHER_SCHEMA)
    ).toBeNull();
    expect(
      plainTextBodyFallback("<other/>", OPTIONAL_MESSAGE_AND_OTHER_SCHEMA)
    ).toBeNull();
    expect(
      plainTextBodyFallback(
        '<other attr="1" />',
        OPTIONAL_MESSAGE_AND_OTHER_SCHEMA
      )
    ).toBeNull();
    expect(
      plainTextBodyFallback(
        "<other2>hello</other2>",
        OPTIONAL_MESSAGE_AND_OTHER_SCHEMA
      )
    ).toEqual({ message: "hello" });
    expect(
      plainTextBodyFallback(
        "  <note a='1' />hello <br/>world  ",
        REQUIRED_MESSAGE_SCHEMA
      )
    ).toEqual({ message: "hello world" });
  });

  it("handles 16KB unclosed property tags with whitespace in linear time", () => {
    const adversarial = `<other${" ".repeat(16_384)}x`;
    const { elapsedMs, result } = measureMs(() =>
      plainTextBodyFallback(adversarial, OPTIONAL_MESSAGE_AND_OTHER_SCHEMA)
    );

    expect(result).toEqual({ message: adversarial });
    expect(elapsedMs).toBeLessThan(ADVERSARIAL_BUDGET_MS);
  });

  it("handles 16KB unclosed generic XML tags with whitespace in linear time", () => {
    const adversarial = `<foo${" ".repeat(16_384)}x`;
    const { elapsedMs, result } = measureMs(() =>
      plainTextBodyFallback(adversarial, REQUIRED_MESSAGE_SCHEMA)
    );

    expect(result).toEqual({ message: adversarial });
    expect(elapsedMs).toBeLessThan(ADVERSARIAL_BUDGET_MS);
  });

  it("handles repeated 16KB unclosed tags and trailing comment openers in linear time", () => {
    const repeatedUnclosed = `${"<other ".repeat(3000)}x`;
    const fallbackMeasurement = measureMs(() =>
      plainTextBodyFallback(repeatedUnclosed, OPTIONAL_MESSAGE_AND_OTHER_SCHEMA)
    );
    expect(fallbackMeasurement.result).toEqual({ message: repeatedUnclosed });
    expect(fallbackMeasurement.elapsedMs).toBeLessThan(ADVERSARIAL_BUDGET_MS);

    const trailingTagMeasurement = measureMs(() =>
      findTrailingUnclosedStringTag({
        toolContent: repeatedUnclosed,
        stringPropertyNames: new Set(["message", "other"]),
      })
    );
    expect(trailingTagMeasurement.result).toBeNull();
    expect(trailingTagMeasurement.elapsedMs).toBeLessThan(
      ADVERSARIAL_BUDGET_MS
    );

    const emptyRepairMeasurement = measureMs(() =>
      buildEmptyTrailingStringTagProgressContent({
        tagName: "other",
        toolContent: repeatedUnclosed,
      })
    );
    expect(emptyRepairMeasurement.result).toBeNull();
    expect(emptyRepairMeasurement.elapsedMs).toBeLessThan(
      ADVERSARIAL_BUDGET_MS
    );

    const trailingComments = `<b>ok</b>${"<!--".repeat(4096)}`;
    const commentMeasurement = measureMs(() =>
      plainTextBodyFallback(trailingComments, REQUIRED_MESSAGE_SCHEMA)
    );
    expect(commentMeasurement.result).toEqual({
      message: `ok${"<!--".repeat(4096)}`,
    });
    expect(commentMeasurement.elapsedMs).toBeLessThan(ADVERSARIAL_BUDGET_MS);
  });
});
