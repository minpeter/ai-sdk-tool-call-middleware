const NON_WHITESPACE_RE = /\S/;
const POTENTIAL_GLM5_TOOL_CALL_CHAR_RE = /[<[{]/;

export function isDefinitelyPlainGlm5Text(text: string): boolean {
  return (
    NON_WHITESPACE_RE.test(text) && !POTENTIAL_GLM5_TOOL_CALL_CHAR_RE.test(text)
  );
}
