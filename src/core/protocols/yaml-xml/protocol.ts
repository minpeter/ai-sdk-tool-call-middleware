import { formatToolsWithPromptTemplate } from "../../utils/primitives/protocol-utils";
import type { TCMProtocol } from "../protocol-interface";
import {
  extractYamlXmlToolCallSegments,
  parseYamlXmlGeneratedText,
} from "./generated-text";
import { createYamlXmlStreamParser } from "./stream-parser";
import { formatYamlXmlToolCall } from "./tool-call-formatting";

export interface YamlXmlProtocolOptions {
  /**
   * Whether to include a system prompt example showing YAML multiline syntax.
   * @default true
   */
  includeMultilineExample?: boolean;
}

export const yamlXmlProtocol = (
  _protocolOptions?: YamlXmlProtocolOptions
): TCMProtocol => ({
  formatTools({ tools, toolSystemPromptTemplate }) {
    return formatToolsWithPromptTemplate({ tools, toolSystemPromptTemplate });
  },

  formatToolCall: formatYamlXmlToolCall,

  parseGeneratedText({ text, tools, options }) {
    return parseYamlXmlGeneratedText({ text, tools, options });
  },

  createStreamParser({ tools, options }) {
    return createYamlXmlStreamParser({ tools, options });
  },

  extractToolCallSegments({ text, tools }) {
    return extractYamlXmlToolCallSegments({ text, tools });
  },
});
