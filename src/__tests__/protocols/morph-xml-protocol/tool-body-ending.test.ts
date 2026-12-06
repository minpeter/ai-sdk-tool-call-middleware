import { describe, expect, it } from "vitest";
import { withoutPartialClosingTag } from "../../../core/protocols/morph-xml/tool-body-ending";

describe("withoutPartialClosingTag", () => {
  it.each([
    ["a bare `<`", "<path>a</path><", "<path>a</path>"],
    ["`</`", "<path>a</path></", "<path>a</path>"],
    [
      "`</` and part of the tool name",
      "<path>a</path></write_fi",
      "<path>a</path>",
    ],
    [
      "`</ ` and the whole tool name",
      "<path>a</path></ write_file ",
      "<path>a</path>",
    ],
  ])("drops %s at the end", (_label, body, expected) => {
    expect(withoutPartialClosingTag(body, "write_file")).toBe(expected);
  });

  it.each([
    ["an opening tag that starts like the tool name", "<path>a</path><write"],
    ["an opening tag of the tool name", "<path>a</path><write_file"],
    ["a closing tag of another name", "<path>a</path></writer"],
    ["a closing tag of a shorter name", "<path>a</path></path"],
  ])("keeps %s", (_label, body) => {
    expect(withoutPartialClosingTag(body, "write_file")).toBe(body);
  });
});
