import { describe, expect, it, vi } from "vitest";

import { morphXmlProtocol } from "../../../../core/protocols/morph-xml/protocol";

describe("morphXmlProtocol parseGeneratedText without onError", () => {
  it("does not warn to console and returns original text when parsing fails", () => {
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {
      // Intentionally empty - we're mocking to suppress warnings
    });

    const p = morphXmlProtocol();
    // A call cut off inside its argument value is dropped (only a missing
    // closing tool tag, as in "<a><x>1</x>", still makes a call).
    const text = "<a><x>1"; // Cut off before </x> and </a>
    const result = p.parseGeneratedText({
      text,
      tools: [{ name: "a" } as any] as any,
      options: undefined as any,
    });

    expect(warnSpy).not.toHaveBeenCalled();
    expect(result).toEqual([{ type: "text", text }]);
    warnSpy.mockRestore();
  });
});
