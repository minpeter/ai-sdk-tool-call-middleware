export type {
  PipelineConfig,
  ToolCallHeuristic,
} from "./engine";

export {
  applyHeuristicPipeline,
  createIntermediateCall,
} from "./engine";

export {
  balanceTags,
  balanceTagsHeuristic,
  dedupeShellStringTagsHeuristic,
  dedupeSingleTag,
  defaultPipelineConfig,
  escapeInvalidLt,
  escapeInvalidLtHeuristic,
  getStringPropertyNames,
  normalizeCloseTagsHeuristic,
  shouldDeduplicateStringTags,
} from "./xml-defaults";
