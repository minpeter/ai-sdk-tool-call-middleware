import { describe, expect, it } from "vitest";
import {
  runGenerate,
  runStream,
  STREAM_CHUNK_SIZES,
  stringTool,
} from "../parity-helpers";

/**
 * The generate scanner skips `<!…>` and `<?…>` (comments, declarations,
 * processing instructions) up to their `>`, so a `</write>` inside one does
 * not end the call. The stream's closing-tag scan must skip them the same
 * way, also when they are split across chunks.
 */

const writeTool = stringTool("write", "path", "content");

describe("morph-xml stream: tool closing tags inside comments", () => {
  it.each([
    ["a comment", "<!-- </write> -->"],
    ["a processing instruction", "<? </write> ?>"],
    ["a declaration", "<!DOCTYPE </write>"],
    ["a comment before real markup", "a <!-- x --> </p> b"],
    ["a CDATA-like declaration", "<![if </write>]>"],
  ])("%s: same call in both modes", async (_label, content) => {
    const raw = `<write><path>a</path><content>${content}</content></write> after`;
    const expected = [{ toolName: "write", input: { path: "a", content } }];
    const generated = runGenerate(raw, [writeTool]);
    expect(generated.calls).toEqual(expected);
    expect(generated.text).toBe(" after");
    for (const chunkSize of STREAM_CHUNK_SIZES) {
      const streamed = await runStream(raw, [writeTool], chunkSize);
      expect(streamed.calls).toEqual(expected);
      expect(streamed.text).toBe(" after");
    }
  });
});
