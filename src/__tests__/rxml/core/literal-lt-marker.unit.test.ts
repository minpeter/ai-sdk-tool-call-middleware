import type { LanguageModelV4FunctionTool } from "@ai-sdk/provider";
import { afterEach, describe, expect, it, vi } from "vitest";
import { scanTopLevelElements } from "../../../rxml/core/top-level-elements";
import { chooseLiteralLtMarker, parse } from "../../../rxml/parse";
import { getStringTypedProperties } from "../../../rxml/schema/coercion";
import {
  runGenerate,
  runStream,
  STREAM_CHUNK_SIZES,
} from "../../protocols/morph-xml-protocol/parity-helpers";

/**
 * Repairs write a marker for a literal `<` and turn it back into `<` after
 * parsing. The marker must never occur in the input, or a value would change.
 */

const FIRST = 0xe0_00;
const LAST = 0xf8_ff;

function privateUseRange(from: number, to: number): string {
  let out = "";
  for (let code = from; code <= to; code += 1) {
    out += String.fromCharCode(code);
  }
  return out;
}

const allPrivateUse = privateUseRange(FIRST, LAST);

const PROTOTYPE_SENSITIVE_ERROR_RE = /Prototype-sensitive/i;

describe("chooseLiteralLtMarker", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("picks the first private-use character when the text has none", () => {
    expect(chooseLiteralLtMarker("<a>x</a>")).toBe("\uE000");
  });

  it("picks a private-use character the text does not hold", () => {
    const xml = `<a>${privateUseRange(FIRST, FIRST + 0xff)}</a>`;
    const marker = chooseLiteralLtMarker(xml);
    expect(marker).toHaveLength(1);
    expect(xml.includes(marker as string)).toBe(false);
  });

  it("picks a pair of different characters absent from a text that holds all of them", () => {
    const xml = `<a>${allPrivateUse}${allPrivateUse.split("").reverse().join("")}</a>`;
    const marker = chooseLiteralLtMarker(xml) as string;
    expect(marker).toHaveLength(2);
    expect(marker[0]).not.toBe(marker[1]);
    expect(xml.includes(marker)).toBe(false);
  });

  it("searches the text a bounded number of times, however many private-use characters it holds", () => {
    const xml = `<a>${"x".repeat(10_000)}${privateUseRange(FIRST, FIRST + 5000)}</a>`;
    const includes = vi.spyOn(String.prototype, "includes");
    const indexOf = vi.spyOn(String.prototype, "indexOf");
    chooseLiteralLtMarker(xml);
    expect(includes.mock.calls.length + indexOf.mock.calls.length).toBeLessThan(
      10
    );
  });
});

describe("morph-xml: a literal `<` with every private-use character present", () => {
  const tool: LanguageModelV4FunctionTool = {
    type: "function",
    name: "w",
    inputSchema: {
      type: "object",
      properties: {
        a: { type: "string" },
        tags: { type: "array", items: { type: "string" } },
      },
    },
  };

  it("keeps the `<` and the private-use text exactly, in both modes", async () => {
    const raw = `<w><a>${allPrivateUse}</a><tags><item>1 < 2</item></tags></w>`;
    const expected = [
      { toolName: "w", input: { a: allPrivateUse, tags: ["1 < 2"] } },
    ];
    expect(runGenerate(raw, [tool]).calls).toEqual(expected);
    for (const chunkSize of STREAM_CHUNK_SIZES.filter((size) => size > 7)) {
      expect((await runStream(raw, [tool], chunkSize)).calls).toEqual(expected);
    }
  });

  it("restores literal `<` inside JSON container object keys, rejects prototype keys, and scans unclosed JSON containers linearly", () => {
    const mapSchema = {
      type: "object",
      properties: {
        map: { type: "object" },
        edits: {
          anyOf: [
            {
              type: "array",
              items: {
                anyOf: [
                  {
                    type: "object",
                    properties: { oldText: { type: "string" } },
                  },
                  { type: "null" },
                ],
              },
            },
            { type: "null" },
          ],
        },
      },
    };
    const parsedMap = parse(
      '<map>{"a < b": 1, "c <d": "e < f"}</map>',
      mapSchema,
      { repair: true }
    );
    expect(parsedMap).toEqual({
      map: { "a < b": 1, "c <d": "e < f" },
    });

    const parsedEdits = parse(
      "<edits><edit><oldText>hi</oldText></edit></edits>",
      mapSchema,
      { repair: true }
    );
    expect(parsedEdits).toEqual({ edits: [{ oldText: "hi" }] });

    expect(() =>
      parse('<map>{"__proto__":{"a":1}}</map>', mapSchema, { repair: false })
    ).toThrow(PROTOTYPE_SENSITIVE_ERROR_RE);
    expect(() =>
      parse('<map>{"__proto__":{"a":1}}</map>', mapSchema, { repair: true })
    ).toThrow();

    // Legitimate JSON-encoded private-use characters in keys/values stay intact
    // under repair mode (even when another field requires bare-`<` repair).
    expect(
      parse('<map>{"\\uE000": "\\uE000", "a < b": "x < y"}</map>', mapSchema, {
        repair: true,
      })
    ).toEqual({
      map: { "\uE000": "\uE000", "a < b": "x < y" },
    });

    // Deterministic step counter on jsonValueEnd/jsonStringEnd proves linearity
    // on both `<edits>[</edits>` and quote-parity-flipping `<edits>[\"</edits>`.
    for (const pattern of ["<edits>[</edits>", '<edits>[\\"</edits>']) {
      const repeated = pattern.repeat(2000);
      let scanSteps = 0;
      scanTopLevelElements(repeated, {
        rawTextNames: new Set(),
        jsonNames: new Set(["edits"]),
        onJsonScanStep: () => {
          scanSteps += 1;
        },
      });
      expect(scanSteps, pattern).toBeGreaterThan(0);
      expect(scanSteps, pattern).toBeLessThan(repeated.length * 4);
    }

    // Cyclic schemas must not overflow getStringTypedProperties, and untyped
    // arrays must not leave `<item>` shielded.
    const cyclic: Record<string, unknown> = {
      type: "object",
      properties: { name: { type: "string" } },
    };
    (cyclic.properties as Record<string, unknown>).self = cyclic;
    expect(getStringTypedProperties(cyclic)).toEqual(new Set(["name"]));

    // Path-aware shielding preserves string `<item>` while keeping array-item
    // `<item>` wrappers unshielded.
    const mixedItemSchema = {
      type: "object",
      properties: {
        item: { type: "string" },
        arr: { type: "array" },
        list: {
          type: "array",
          items: {
            type: "object",
            properties: {
              item: { type: "string" },
            },
          },
        },
      },
    };
    expect(
      parse(
        "<item>a < b</item><arr><item><x>1</x></item></arr><list><item><item>c < d</item></item></list>",
        mixedItemSchema,
        { repair: true, throwOnDuplicateStringTags: false }
      )
    ).toEqual({
      item: "a < b",
      arr: [{ x: "1" }],
      list: [{ item: "c < d" }],
    });
  });
});
