import { schemaAllowsNull } from "../../../schema-coerce";
import { stableFullyXmlEscapedPrefix } from "../../../shared/xml-escape";
import { toolCallInputHasSchemaAwarePrototypeSensitiveValue } from "../../utils/coercion/tool-call-coercion";
import { getToolInputPropertySchema } from "../../utils/coercion/tool-call-object-schema";
import type { ResolvedGlm5ProtocolOptions } from "./call-types";
import {
  IMPLICIT_VALUE_CLOSE_RECOVERY,
  MISSING_VALUE_CLOSE_RECOVERY,
  VALUE_CLOSED_BY_ARG_KEY_RECOVERY,
} from "./call-types";
import {
  isPrototypeSensitiveRawArgumentKey,
  resolveArgumentName,
} from "./name-resolution";
import type { Glm5StructuralTag } from "./tag-scanning";
import {
  findGlm5StructuralValueClose,
  findGlm5Tag,
  glm5PartialTagOverlap,
  isBalancedGlm5ValueClose,
} from "./tag-scanning";
import {
  isIncrementallyStreamableGlm5StringSchema,
  normalizeGlm5StringValue,
  parseCompletedGlm5Value,
  safeAssignGlm5Arg,
} from "./value-parsing";

interface TaggedArgument {
  /**
   * In a snapshot of a call still streaming in, the value ends at a
   * `</arg_value>` that nothing follows yet: more value text may still come
   * after it.
   */
  closeIsTentative: boolean;
  consumedUntil: number;
  hasPartialValue: boolean;
  nextTagCursor: number;
  rawKey: string;
  rawValue: string;
  valueIsComplete: boolean;
}

type TaggedArgumentSearch =
  | { kind: "found"; value: TaggedArgument }
  | { kind: "stop" };

type TaggedArgumentValue =
  | { kind: "rejected" | "skipped" }
  | { kind: "value"; value: unknown };

interface ParsedGlm5TaggedArguments {
  consumedUntil: number;
  hasPartialValue: boolean;
}

function findImplicitNextArgKeyBoundary(options: {
  args: Record<string, unknown>;
  body: string;
  currentRawKey: string;
  from: number;
  protocolOptions: ResolvedGlm5ProtocolOptions;
  schema: unknown;
  tags: Glm5StructuralTag[];
  until: number;
}): number {
  if (!options.schema) {
    return -1;
  }
  const currentResolved = resolveArgumentName({
    args: options.args,
    rawName: options.currentRawKey,
    recoverNames: options.protocolOptions.recoverNames,
    schema: options.schema,
  });
  for (let idx = options.from; idx < options.until; idx += 1) {
    const candidateKeyOpen = options.tags[idx];
    if (candidateKeyOpen?.name !== "arg_key" || candidateKeyOpen.closing) {
      continue;
    }
    const candidateValueOpenIdx = findGlm5Tag(
      options.tags,
      idx + 1,
      "arg_value",
      false
    );
    const candidateValueOpen = options.tags[candidateValueOpenIdx];
    if (!candidateValueOpen || candidateValueOpenIdx >= options.until) {
      continue;
    }
    const candidateKeyCloseIdx = findGlm5Tag(
      options.tags,
      idx + 1,
      "arg_key",
      true
    );
    const candidateKeyClose = options.tags[candidateKeyCloseIdx];
    const candidateKeyEnd =
      candidateKeyClose && candidateKeyClose.start < candidateValueOpen.start
        ? candidateKeyClose.start
        : candidateValueOpen.start;
    const candidateRawKey = options.body
      .slice(candidateKeyOpen.end, candidateKeyEnd)
      .trim();
    if (
      candidateRawKey.length === 0 ||
      candidateRawKey.includes("\n") ||
      candidateRawKey.includes("\r") ||
      isPrototypeSensitiveRawArgumentKey(candidateRawKey)
    ) {
      continue;
    }
    const resolvedNext = resolveArgumentName({
      args: options.args,
      rawName: candidateRawKey,
      recoverNames: options.protocolOptions.recoverNames,
      schema: options.schema,
    });
    if (
      resolvedNext &&
      resolvedNext.value !== currentResolved?.value &&
      !Object.hasOwn(options.args, resolvedNext.value)
    ) {
      return idx;
    }
  }
  return -1;
}

function buildUnclosedTaggedArgument(options: {
  body: string;
  complete: boolean;
  rawKey: string;
  recoveries: string[];
  schema: unknown;
  tags: Glm5StructuralTag[];
  valueOpen: Glm5StructuralTag;
  valueOpenIndex: number;
}): TaggedArgumentSearch {
  let rawValue = options.body.slice(options.valueOpen.end);
  if (options.complete) {
    options.recoveries.push(MISSING_VALUE_CLOSE_RECOVERY);
  } else {
    // Hold back any unclosed `<arg_key>` or tentative `</arg_value>` (e.g.
    // followed by a stray `</arg_key>` before `<arg_key>` arrives) so streamed
    // deltas never leak closing markup if the value closes there.
    const pendingKeyOpenIdx = options.schema
      ? findGlm5Tag(options.tags, options.valueOpenIndex + 1, "arg_key", false)
      : -1;
    const pendingKeyOpen = options.tags[pendingKeyOpenIdx];
    const pendingValueCloseIdx = findGlm5Tag(
      options.tags,
      options.valueOpenIndex + 1,
      "arg_value",
      true
    );
    const pendingValueClose = options.tags[pendingValueCloseIdx];
    const cutoff =
      pendingKeyOpen && pendingValueClose
        ? Math.min(pendingKeyOpen.start, pendingValueClose.start)
        : (pendingKeyOpen?.start ?? pendingValueClose?.start ?? null);
    if (cutoff === null) {
      const overlap = glm5PartialTagOverlap(rawValue);
      if (overlap > 0) {
        rawValue = rawValue.slice(0, -overlap);
      }
    } else {
      rawValue = options.body.slice(options.valueOpen.end, cutoff);
    }
  }
  return {
    kind: "found",
    value: {
      closeIsTentative: false,
      consumedUntil: options.body.length,
      hasPartialValue: !options.complete,
      nextTagCursor: options.tags.length,
      rawKey: options.rawKey,
      rawValue,
      valueIsComplete: options.complete,
    },
  };
}

function buildClosedTaggedArgument(options: {
  body: string;
  complete: boolean;
  rawKey: string;
  recoveries: string[];
  tags: Glm5StructuralTag[];
  valueClose: Glm5StructuralTag;
  valueCloseIndex: number;
  valueOpen: Glm5StructuralTag;
}): TaggedArgumentSearch {
  if (options.valueClose.name === "arg_key") {
    options.recoveries.push(VALUE_CLOSED_BY_ARG_KEY_RECOVERY);
  }
  const following = options.tags[options.valueCloseIndex + 1];
  const strayKeyClose =
    options.valueClose.name === "arg_value" &&
    following?.name === "arg_key" &&
    following.closing
      ? following
      : undefined;
  if (strayKeyClose) {
    options.recoveries.push("recovered-stray-arg-key-close");
  }
  const nextCursor = strayKeyClose
    ? options.valueCloseIndex + 2
    : options.valueCloseIndex + 1;
  return {
    kind: "found",
    value: {
      closeIsTentative:
        !options.complete && options.tags[nextCursor] === undefined,
      consumedUntil: strayKeyClose ? strayKeyClose.end : options.valueClose.end,
      hasPartialValue: false,
      nextTagCursor: nextCursor,
      rawKey: options.rawKey,
      rawValue: options.body.slice(
        options.valueOpen.end,
        options.valueClose.start
      ),
      valueIsComplete: true,
    },
  };
}

function findNextTaggedArgument(options: {
  args: Record<string, unknown>;
  body: string;
  closedBody: boolean;
  complete: boolean;
  protocolOptions: ResolvedGlm5ProtocolOptions;
  recoveries: string[];
  schema: unknown;
  tagCursor: number;
  tags: Glm5StructuralTag[];
}): TaggedArgumentSearch {
  const keyOpenIndex = findGlm5Tag(
    options.tags,
    options.tagCursor,
    "arg_key",
    false
  );
  const keyOpen = options.tags[keyOpenIndex];
  if (!keyOpen) {
    return { kind: "stop" };
  }
  const keyCloseIndex = findGlm5Tag(
    options.tags,
    keyOpenIndex + 1,
    "arg_key",
    true
  );
  const valueOpenIndex = findGlm5Tag(
    options.tags,
    keyOpenIndex + 1,
    "arg_value",
    false
  );
  const valueOpen = options.tags[valueOpenIndex];
  if (!valueOpen) {
    return { kind: "stop" };
  }

  const keyClose = options.tags[keyCloseIndex];
  const hasKeyClose = Boolean(keyClose && keyClose.start < valueOpen.start);
  const keyEnd = hasKeyClose && keyClose ? keyClose.start : valueOpen.start;
  if (!hasKeyClose) {
    options.recoveries.push("recovered-missing-arg-key-close");
  }

  const rawKey = options.body.slice(keyOpen.end, keyEnd).trim();
  const valueCloseIndex = findGlm5StructuralValueClose(
    options.body,
    options.tags,
    valueOpenIndex + 1,
    options.closedBody
  );
  const valueClose = options.tags[valueCloseIndex];
  const isUnbalancedClose =
    valueCloseIndex !== -1 &&
    !isBalancedGlm5ValueClose(options.tags, valueOpenIndex, valueCloseIndex);
  if (valueCloseIndex === -1 || isUnbalancedClose) {
    const implicitNextKeyIdx = findImplicitNextArgKeyBoundary({
      args: options.args,
      body: options.body,
      currentRawKey: rawKey,
      from: valueOpenIndex + 1,
      protocolOptions: options.protocolOptions,
      schema: options.schema,
      tags: options.tags,
      until: valueCloseIndex === -1 ? options.tags.length : valueCloseIndex,
    });
    const implicitNextKey = options.tags[implicitNextKeyIdx];
    if (implicitNextKey) {
      options.recoveries.push(IMPLICIT_VALUE_CLOSE_RECOVERY);
      return {
        kind: "found",
        value: {
          closeIsTentative: false,
          consumedUntil: implicitNextKey.start,
          hasPartialValue: false,
          nextTagCursor: implicitNextKeyIdx,
          rawKey,
          rawValue: options.body.slice(valueOpen.end, implicitNextKey.start),
          valueIsComplete: true,
        },
      };
    }
  }
  if (valueClose) {
    return buildClosedTaggedArgument({
      body: options.body,
      complete: options.complete,
      rawKey,
      recoveries: options.recoveries,
      tags: options.tags,
      valueClose,
      valueCloseIndex,
      valueOpen,
    });
  }

  return buildUnclosedTaggedArgument({
    body: options.body,
    complete: options.complete,
    rawKey,
    recoveries: options.recoveries,
    schema: options.schema,
    tags: options.tags,
    valueOpen,
    valueOpenIndex,
  });
}

/**
 * The part of a string value still streaming in that the final value is sure
 * to start with. Whether the value gets XML-decoded is known only once it
 * ends, so text from its first `&` on waits until then, or until a bare `<`
 * or `&` shows that it stays raw.
 */
function parsePartialTaggedArgumentValue(options: {
  argument: TaggedArgument;
  propertySchema: unknown;
  protocolOptions: ResolvedGlm5ProtocolOptions;
}): TaggedArgumentValue {
  if (!isIncrementallyStreamableGlm5StringSchema(options.propertySchema)) {
    return { kind: "skipped" };
  }
  const value = stableFullyXmlEscapedPrefix(
    normalizeGlm5StringValue({
      complete: false,
      mode: options.protocolOptions.stringBoundaryNormalization,
      value: options.argument.rawValue,
    })
  );
  if (
    schemaAllowsNull(options.propertySchema) &&
    "null".startsWith(value.trim())
  ) {
    return { kind: "skipped" };
  }
  return toolCallInputHasSchemaAwarePrototypeSensitiveValue(
    value,
    options.propertySchema
  )
    ? { kind: "skipped" }
    : { kind: "value", value };
}

function parseTaggedArgumentValue(options: {
  argument: TaggedArgument;
  propertySchema: unknown;
  protocolOptions: ResolvedGlm5ProtocolOptions;
  recoveries: string[];
}): TaggedArgumentValue {
  if (!options.argument.valueIsComplete) {
    return parsePartialTaggedArgumentValue(options);
  }

  const parsed = parseCompletedGlm5Value(
    options.argument.rawValue,
    options.propertySchema,
    options.protocolOptions.stringBoundaryNormalization,
    options.protocolOptions.recoverOpaqueObjectReferences
  );
  if (!parsed.ok) {
    return { kind: "rejected" };
  }
  // A tentatively closed value may still continue with literal `</arg_value>`
  // text: if it was XML-decoded, coerced to a non-string (`null`, number,
  // boolean, JSON), or uses a non-streamable string schema (`enum`/`const`),
  // defer emitting it until the close is confirmed.
  if (
    options.argument.closeIsTentative &&
    (parsed.decoded ||
      typeof parsed.value !== "string" ||
      !isIncrementallyStreamableGlm5StringSchema(options.propertySchema))
  ) {
    return parsePartialTaggedArgumentValue(options);
  }
  if (parsed.recovery) {
    options.recoveries.push(parsed.recovery);
  }
  return { kind: "value", value: parsed.value };
}

function assignTaggedArgument(options: {
  args: Record<string, unknown>;
  argument: TaggedArgument;
  protocolOptions: ResolvedGlm5ProtocolOptions;
  recoveries: string[];
  schema: unknown;
}): "assigned" | "rejected" | "skipped" {
  if (isPrototypeSensitiveRawArgumentKey(options.argument.rawKey)) {
    return "rejected";
  }
  const resolvedKey = resolveArgumentName({
    args: options.args,
    rawName: options.argument.rawKey,
    recoverNames: options.protocolOptions.recoverNames,
    schema: options.schema,
  });
  if (!resolvedKey) {
    options.recoveries.push("dropped-unknown-argument-key");
    return "skipped";
  }
  if (resolvedKey.recovered) {
    options.recoveries.push("recovered-argument-key");
  }
  const propertySchema = getToolInputPropertySchema(
    options.schema,
    resolvedKey.value,
    options.args
  );
  const parsedValue = parseTaggedArgumentValue({
    argument: options.argument,
    propertySchema,
    protocolOptions: options.protocolOptions,
    recoveries: options.recoveries,
  });
  if (parsedValue.kind !== "value") {
    return parsedValue.kind;
  }
  return safeAssignGlm5Arg(
    options.args,
    resolvedKey.value,
    parsedValue.value,
    options.recoveries
  )
    ? "assigned"
    : "rejected";
}

export function parseGlm5TaggedArguments(options: {
  args: Record<string, unknown>;
  argsStart: number;
  body: string;
  /** The body ends at the call's `</tool_call>`, not at a cut or a chunk. */
  closedBody: boolean;
  complete: boolean;
  protocolOptions: ResolvedGlm5ProtocolOptions;
  recoveries: string[];
  schema: unknown;
  tags: Glm5StructuralTag[];
}): ParsedGlm5TaggedArguments | null {
  let hasPartialValue = false;
  let tagCursor = 0;
  let consumedUntil = options.argsStart;
  while (tagCursor < options.tags.length) {
    const found = findNextTaggedArgument({
      args: options.args,
      body: options.body,
      closedBody: options.closedBody,
      complete: options.complete,
      protocolOptions: options.protocolOptions,
      recoveries: options.recoveries,
      schema: options.schema,
      tagCursor,
      tags: options.tags,
    });
    if (found.kind === "stop") {
      break;
    }
    const argument = found.value;
    const {
      consumedUntil: argumentConsumedUntil,
      hasPartialValue: argumentHasPartialValue,
      nextTagCursor,
    } = argument;
    tagCursor = nextTagCursor;
    consumedUntil = argumentConsumedUntil;
    hasPartialValue ||= argumentHasPartialValue;
    const assignment = assignTaggedArgument({
      args: options.args,
      argument,
      protocolOptions: options.protocolOptions,
      recoveries: options.recoveries,
      schema: options.schema,
    });
    if (assignment === "rejected") {
      return null;
    }
  }
  return { consumedUntil, hasPartialValue };
}
