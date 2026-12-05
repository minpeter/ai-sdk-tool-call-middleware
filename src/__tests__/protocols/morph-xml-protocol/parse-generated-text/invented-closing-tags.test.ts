import { describe, expect, it } from "vitest";
import {
  runGenerate,
  runStream,
  STREAM_CHUNK_SIZES,
  stringTool,
} from "../parity-helpers";

/**
 * Live (kimi-latest + sijawara-concise, longfile step 1): a written file
 * ended with `</lines.length></p></text.length></3>`, closing tags the model
 * never wrote, invented by the repair for code such as `i < lines.length`,
 * `"<p>"` and `i <3`. No emitted value may hold text that is not in the
 * model output: each value must be a verbatim slice of the raw text (the
 * code itself holds `"</p>"`, so matching tags against the whole output
 * would miss an invented `</p>`).
 */

const writeTool = stringTool("write", "path", "content");
const code =
  'function f(lines) {\n  let i = 0;\n  while (i < lines.length) i++;\n  return "<p>" + i + "</p>" + (i <3 ? "x" : "y");\n}\nmodule.exports = { f };\n';

const CLOSING_TAG_REGEX = /<\/[^>]+>/g;

/** Closing tags in `value` beyond those in the raw text it was read from. */
function inventedClosingTags(value: string, raw: string): string[] {
  const start = raw.indexOf("<content>") + "<content>".length;
  const region = raw.slice(start, start + value.length);
  if (region === value) {
    return [];
  }
  const available: string[] = region.match(CLOSING_TAG_REGEX) ?? [];
  return (value.match(CLOSING_TAG_REGEX) ?? []).filter((tag) => {
    const index = available.indexOf(tag);
    if (index === -1) {
      return true;
    }
    available.splice(index, 1);
    return false;
  });
}

describe("morph-xml: repairs never invent closing tags", () => {
  it.each([
    [
      "closed",
      `<write>\n<path>src/f.js</path>\n<content>${code}</content>\n</write>`,
    ],
    [
      "missing </content>",
      `<write>\n<path>src/f.js</path>\n<content>${code}</write>`,
    ],
    [
      "live-like tail",
      `<write>\n<path>src/f.js</path>\n<content>${code}<|close|>argument>\n</write>`,
    ],
  ])("%s: same calls in both modes, no invented tags", async (_label, raw) => {
    const generated = runGenerate(raw, [writeTool]);
    // A dropped call must not pass for one without invented tags.
    expect(generated.calls).toHaveLength(1);
    for (const call of generated.calls) {
      const { content } = call.input as { content: string };
      expect(inventedClosingTags(content, raw)).toEqual([]);
      expect(content.startsWith(code)).toBe(true);
    }
    for (const chunkSize of STREAM_CHUNK_SIZES) {
      const streamed = await runStream(raw, [writeTool], chunkSize);
      expect(streamed.calls).toEqual(generated.calls);
    }
  });

  it("keeps the closed value exact", () => {
    const raw = `<write>\n<path>src/f.js</path>\n<content>${code}</content>\n</write>`;
    expect(runGenerate(raw, [writeTool]).calls).toEqual([
      { toolName: "write", input: { path: "src/f.js", content: code } },
    ]);
  });
});
