import type {
  LanguageModelV4FunctionTool,
  LanguageModelV4StreamPart,
} from "@ai-sdk/provider";
import { generateId } from "../primitives/id";
import { trackBufferedTextAnnotations } from "../response/text-citations";
import { isSideChannelStreamPart } from "../streaming/side-channel-stream-part";
import type { ToolCallJsonRecoveryResult } from "./generated-text-json-recovery";
import { recoverToolCallFromJsonCandidatesWithStatus } from "./generated-text-json-recovery";
import { RECOVERABLE_QWEN_CALL_TAGS } from "./generated-text-qwen-markup";

/**
 * Maximum number of characters held back while a text block is still a
 * plausible bare-JSON tool call. Mirrors the candidate size cap used by the
 * non-streaming recovery scan.
 */
const MAX_HELD_BLOCK_LENGTH = 10_000;

/**
 * Fenced blocks are held only for info strings the non-streaming recovery
 * scan actually parses (```json / ```yaml / ```xml or none). A ```python
 * block can never resolve to a tool call, so it streams through.
 */
const RECOVERABLE_FENCE_REGEX = /^```(?:json|ya?ml|xml)?\s*(?:\n|$)/i;
const FENCE_PREFIX = "```";
const RECOVERABLE_TOOL_CALL_TAG = "<tool_call>";
const ASCII_WHITESPACE_REGEX = /\s/;

type StreamController =
  TransformStreamDefaultController<LanguageModelV4StreamPart>;

interface HeldTextBlock {
  content: string;
  id: string;
  /** Null when held from the middle of a block that already started. */
  startPart: LanguageModelV4StreamPart | null;
}

/** A block streaming through unheld, watched for a mid-block JSON call. */
interface WatchedTextBlock {
  id: string;
  /** Text not yet forwarded: a possible `{"name":` prefix at its end. */
  pending: string;
  /** Text already forwarded, for the protocol's recovery gate. */
  prefix: string;
}

const NAME_ENVELOPE_KEYS = [
  "name",
  "tool",
  "function",
  "arguments",
  "parameters",
  "args",
];
/**
 * `{`, then optionally a single- or double-quoted key and a colon, with any
 * JSON whitespace between them. Sticky: matched in place at each `{`.
 */
const NAME_ENVELOPE_HEAD_REGEX =
  /\{\s*(?:(["'])([A-Za-z0-9_$-]*)(\1?)\s*(:?))?/y;

function getSingleToolPropertyKeys(
  tools: LanguageModelV4FunctionTool[]
): string[] {
  if (tools.length !== 1) {
    return [];
  }
  const schema = tools[0]?.inputSchema as
    | { properties?: Record<string, unknown> }
    | undefined;
  if (!schema?.properties || typeof schema.properties !== "object") {
    return [];
  }
  return Object.keys(schema.properties);
}

/**
 * The `{` at `index` as a recoverable JSON head: `confirmed` (`{"name":`,
 * `{'name':`, `{"arguments":`, or single-tool property key), `possible` (the
 * text ends while it could still become one), or null.
 */
function classifyNameEnvelopeHead(
  text: string,
  index: number,
  candidateKeys: readonly string[]
): "confirmed" | "possible" | null {
  NAME_ENVELOPE_HEAD_REGEX.lastIndex = index;
  const head = NAME_ENVELOPE_HEAD_REGEX.exec(text);
  const whole = head?.[0] ?? "{";
  if (whole.length > MAX_HELD_BLOCK_LENGTH) {
    return null;
  }
  const [, openQuote, key, closeQuote, colon] = head ?? [];
  const atEnd = index + whole.length >= text.length;
  if (openQuote === undefined) {
    // Only whitespace after the `{` so far.
    return atEnd ? "possible" : null;
  }
  const keyText = key ?? "";
  if (colon && candidateKeys.includes(keyText)) {
    return "confirmed";
  }
  const couldGrow =
    atEnd &&
    (closeQuote
      ? candidateKeys.includes(keyText)
      : candidateKeys.some((name) => name.startsWith(keyText)));
  return couldGrow ? "possible" : null;
}

function classifyMidBlockTagStart(
  text: string,
  index: number
): "confirmed" | "possible" | null {
  const lower = text.slice(index).toLowerCase();
  if (lower.startsWith(RECOVERABLE_TOOL_CALL_TAG)) {
    return "confirmed";
  }
  if (RECOVERABLE_TOOL_CALL_TAG.startsWith(lower)) {
    return "possible";
  }
  for (const tagName of RECOVERABLE_QWEN_CALL_TAGS) {
    const tagPrefix = `<${tagName}`;
    if (tagPrefix.startsWith(lower)) {
      return "possible";
    }
    if (!lower.startsWith(tagPrefix)) {
      continue;
    }
    const next = lower[tagPrefix.length];
    if (next === undefined) {
      return "possible";
    }
    if (next === "=" || next === ">" || ASCII_WHITESPACE_REGEX.test(next)) {
      return "confirmed";
    }
  }
  return null;
}

/**
 * Where a bare JSON call candidate (`{"name":…}`, `{'name':…}`,
 * `{"arguments":…}`, single-tool bare `{…}`) or Qwen call tag (`<function=…`)
 * starts in `text`, and whether its head is complete or could still grow.
 */
function findNameEnvelopeStart(
  text: string,
  candidateKeys: readonly string[]
): { confirmed: boolean; index: number } | null {
  let from = 0;
  while (from < text.length) {
    const brace = text.indexOf("{", from);
    const lt = text.indexOf("<", from);
    if (brace === -1 && lt === -1) {
      return null;
    }
    let index: number;
    if (brace === -1) {
      index = lt;
    } else if (lt === -1) {
      index = brace;
    } else {
      index = Math.min(brace, lt);
    }
    const kind =
      text[index] === "{"
        ? classifyNameEnvelopeHead(text, index, candidateKeys)
        : classifyMidBlockTagStart(text, index);
    if (kind !== null) {
      return { confirmed: kind === "confirmed", index };
    }
    from = index + 1;
  }
  return null;
}

function fenceStillViable(leading: string): boolean {
  if (leading.length < FENCE_PREFIX.length) {
    return FENCE_PREFIX.startsWith(leading);
  }
  if (!leading.startsWith(FENCE_PREFIX)) {
    return false;
  }
  const firstLineEnd = leading.indexOf("\n");
  if (firstLineEnd === -1) {
    // Info string still streaming in; keep holding only while it could
    // still become a recoverable fence.
    return RECOVERABLE_FENCE_REGEX.test(`${leading}\n`) || leading.length < 12;
  }
  return RECOVERABLE_FENCE_REGEX.test(leading.slice(0, firstLineEnd + 1));
}

function recoverableTagStillViable(leading: string): boolean {
  const lower = leading.toLowerCase();
  if (
    RECOVERABLE_TOOL_CALL_TAG.startsWith(lower) ||
    lower.startsWith(RECOVERABLE_TOOL_CALL_TAG)
  ) {
    return true;
  }

  for (const tagName of RECOVERABLE_QWEN_CALL_TAGS) {
    const tagStart = `<${tagName}`;
    if (tagStart.startsWith(lower)) {
      return true;
    }
    if (!lower.startsWith(tagStart)) {
      continue;
    }
    const next = lower[tagStart.length];
    return (
      next === undefined ||
      next === "=" ||
      next === ">" ||
      next === "/" ||
      ASCII_WHITESPACE_REGEX.test(next)
    );
  }

  return false;
}

/**
 * Streaming counterpart of `recoverToolCallFromJsonCandidates`: some models
 * emit a bare `{"name": ..., "arguments": ...}` payload without any protocol
 * markup. The generate path recovers those from the final text; without this
 * stage the stream path would leak the JSON as visible text.
 *
 * A text block that starts like a recoverable payload (bare JSON object,
 * array of calls, recoverable code fence, or a leaked tool-call tag) is held
 * back until the block ends (or the stream finishes). If the accumulated
 * block resolves to known tool calls it is re-emitted as full
 * tool-input/tool-call lifecycles; otherwise the block is flushed as
 * ordinary text. Each text block is evaluated independently, mirroring the
 * generate path's per-content-item recovery.
 */
export function createStreamJsonRecoveryTransform({
  allowsRecovery,
  tools,
}: {
  allowsRecovery?: (text: string) => boolean;
  tools: LanguageModelV4FunctionTool[];
}): TransformStream<LanguageModelV4StreamPart, LanguageModelV4StreamPart> {
  if (tools.length === 0) {
    return new TransformStream<
      LanguageModelV4StreamPart,
      LanguageModelV4StreamPart
    >();
  }

  const candidateKeys = [
    ...NAME_ENVELOPE_KEYS,
    ...getSingleToolPropertyKeys(tools),
  ];
  let held: HeldTextBlock | null = null;
  /** The forwarded text of a block held from its middle. */
  let heldPrefix = "";
  let watched: WatchedTextBlock | null = null;
  let openTextId: string | null = null;
  let seenToolCall = false;

  const closeOpenText = (controller: StreamController) => {
    if (openTextId !== null) {
      controller.enqueue({ type: "text-end", id: openTextId });
      openTextId = null;
    }
  };

  const flushHeld = (controller: StreamController, closeBlock: boolean) => {
    if (!held) {
      return;
    }
    if (held.startPart) {
      controller.enqueue(held.startPart);
      openTextId = held.id;
    }
    if (held.content.length > 0) {
      controller.enqueue({
        type: "text-delta",
        id: held.id,
        delta: held.content,
      });
    }
    if (closeBlock) {
      controller.enqueue({ type: "text-end", id: held.id });
      if (openTextId === held.id) {
        openTextId = null;
      }
    }
    held = null;
  };

  const emitRecoveredParts = (
    controller: StreamController,
    recovered: Extract<
      ToolCallJsonRecoveryResult,
      { kind: "dropped-sensitive-candidate" | "recovered" }
    >
  ) => {
    for (const part of recovered.content) {
      if (part.type === "text") {
        if (part.text.length === 0) {
          continue;
        }
        const textId = generateId();
        controller.enqueue({ type: "text-start", id: textId });
        controller.enqueue({
          type: "text-delta",
          id: textId,
          delta: part.text,
        });
        controller.enqueue({ type: "text-end", id: textId });
        continue;
      }
      if (part.type === "tool-call") {
        controller.enqueue({
          type: "tool-input-start",
          id: part.toolCallId,
          toolName: part.toolName,
        });
        if (part.input.length > 0) {
          controller.enqueue({
            type: "tool-input-delta",
            id: part.toolCallId,
            delta: part.input,
          });
        }
        controller.enqueue({ type: "tool-input-end", id: part.toolCallId });
        controller.enqueue(part);
      }
    }
  };

  const resolveHeld = (controller: StreamController, closeBlock: boolean) => {
    if (!held) {
      return;
    }
    if (
      allowsRecovery?.(held.content) === false ||
      (!held.startPart && allowsRecovery?.(heldPrefix) === false)
    ) {
      flushHeld(controller, closeBlock);
      return;
    }
    const recovered = recoverToolCallFromJsonCandidatesWithStatus(
      held.content,
      tools
    );
    const hasToolCall =
      recovered.kind === "recovered" &&
      recovered.content.some((part) => part.type === "tool-call");
    if (
      (recovered.kind === "recovered" && hasToolCall) ||
      recovered.kind === "dropped-sensitive-candidate"
    ) {
      if (!held.startPart) {
        // Held from mid-block: close the part that already streamed.
        controller.enqueue({ type: "text-end", id: held.id });
        if (openTextId === held.id) {
          openTextId = null;
        }
      }
      held = null;
      seenToolCall ||= hasToolCall;
      emitRecoveredParts(controller, recovered);
      return;
    }
    flushHeld(controller, closeBlock);
  };

  const heldBlockStillViable = (content: string): boolean => {
    if (content.length > MAX_HELD_BLOCK_LENGTH) {
      return false;
    }
    // A block can still resolve to a tool call when it starts with a bare
    // JSON object, a JSON array of calls (`[{`), a recoverable code fence,
    // or a literal tool-call tag leaking through a protocol that does not
    // know it — mirroring the candidate shapes of the non-streaming
    // recovery scan.
    const leading = content.trimStart();
    if (leading.length === 0 || leading.startsWith("{")) {
      return true;
    }
    if (leading.startsWith("[")) {
      const second = leading.slice(1).trimStart();
      return second.length === 0 || second.startsWith("{");
    }
    if (leading.startsWith("`")) {
      return fenceStillViable(leading);
    }
    return recoverableTagStillViable(leading);
  };

  const flushWatched = (controller: StreamController, closeBlock = false) => {
    if (!watched) {
      return;
    }
    if (watched.pending.length > 0) {
      controller.enqueue({
        type: "text-delta",
        id: watched.id,
        delta: watched.pending,
      });
    }
    if (closeBlock) {
      controller.enqueue({ type: "text-end", id: watched.id });
      if (openTextId === watched.id) {
        openTextId = null;
      }
    }
    watched = null;
  };

  /**
   * Generate recovers a bare `{"name": …}` call anywhere in a text without
   * protocol calls. A block that did not start like a call is forwarded as
   * it streams, but once such a candidate starts in it (and no tool call has
   * been seen) the rest of the block is held and recovered at its end.
   */
  const watchDelta = (controller: StreamController, delta: string) => {
    if (!watched) {
      return;
    }
    watched.pending += delta;
    const found = seenToolCall
      ? null
      : findNameEnvelopeStart(watched.pending, candidateKeys);
    const forwardUntil = found ? found.index : watched.pending.length;
    if (forwardUntil > 0) {
      const forwarded = watched.pending.slice(0, forwardUntil);
      controller.enqueue({
        type: "text-delta",
        id: watched.id,
        delta: forwarded,
      });
      watched.prefix += forwarded;
      watched.pending = watched.pending.slice(forwardUntil);
    }
    if (found?.confirmed) {
      held = { startPart: null, id: watched.id, content: watched.pending };
      heldPrefix = watched.prefix;
      watched = null;
    }
  };

  /** Returns true when the delta belonged to a held or watched block. */
  const handleTextDelta = (
    controller: StreamController,
    part: Extract<LanguageModelV4StreamPart, { type: "text-delta" }>
  ): boolean => {
    if (watched && part.id === watched.id) {
      watchDelta(controller, part.delta);
      return true;
    }
    if (!(held && part.id === held.id)) {
      return false;
    }
    held.content += part.delta;
    if (heldBlockStillViable(held.content)) {
      return true;
    }
    const { id, startPart, content } = held;
    if (!startPart) {
      flushHeld(controller, false);
      return true;
    }
    // Stream the block from here, watching for a later candidate.
    controller.enqueue(startPart);
    openTextId = id;
    held = null;
    watched = { id, pending: "", prefix: "" };
    watchDelta(controller, content);
    return true;
  };

  const handleTextEnd = (
    controller: StreamController,
    part: Extract<LanguageModelV4StreamPart, { type: "text-end" }>
  ) => {
    if (held && part.id === held.id) {
      resolveHeld(controller, true);
      return;
    }
    if (watched && part.id === watched.id) {
      flushWatched(controller);
    }
    if (openTextId === part.id) {
      openTextId = null;
    }
    // Otherwise a text-end for a block that already streamed through
    // (protocol parsers re-identify published text, so the provider's
    // original block close can arrive while a re-identified block is held).
    // Forward it without disturbing the held block.
    controller.enqueue(part);
  };

  return new TransformStream<
    LanguageModelV4StreamPart,
    LanguageModelV4StreamPart
  >({
    transform(part, controller) {
      if (part.type === "text-start") {
        flushHeld(controller, false);
        flushWatched(controller);
        held = { startPart: part, id: part.id, content: "" };
        return;
      }

      if (part.type === "text-delta" && handleTextDelta(controller, part)) {
        return;
      }

      if (part.type === "text-end") {
        handleTextEnd(controller, part);
        return;
      }

      if (part.type === "finish") {
        resolveHeld(controller, true);
        flushWatched(controller, true);
        closeOpenText(controller);
        controller.enqueue(part);
        return;
      }

      // Raw chunks and heartbeat pings carry no content, so they do not end
      // the held block: flushing here would publish a bare-JSON tool call as
      // text the moment a provider interleaves a keep-alive.
      if (!isSideChannelStreamPart(part)) {
        flushHeld(controller, false);
        flushWatched(controller);
      }
      seenToolCall ||= part.type === "tool-call";
      trackBufferedTextAnnotations(part, held?.id);
      controller.enqueue(part);
    },

    flush(controller) {
      // Defensive: a stream that ends without a finish part still must not
      // swallow held text or leave watched text blocks open.
      resolveHeld(controller, true);
      flushWatched(controller, true);
      closeOpenText(controller);
    },
  });
}
