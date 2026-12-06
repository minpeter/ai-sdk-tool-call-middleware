import { nextTagToken } from "./xml-tag-token-scanner";

type TagToken = ReturnType<typeof nextTagToken>;

interface ShieldActiveProp {
  depth: number;
  name: string;
  nestedToolDepth: number;
  openStart: number;
  sawDeferredToolClose: boolean;
}

interface ShieldBuilderState {
  activeProp: ShieldActiveProp | null;
  awaitingOuterClose: boolean;
  childTagDepth: number;
  lastOutsideTagEnd: number;
  matchedCloseEnd: Map<number, number>;
  pendingShields: Array<{ closeEnd: number; openStart: number }>;
  toolDepth: number;
}

function resetPendingShields(
  state: ShieldBuilderState,
  nextToolDepth: number
): void {
  state.activeProp = null;
  state.pendingShields = [];
  state.awaitingOuterClose = false;
  state.childTagDepth = 0;
  state.toolDepth = nextToolDepth;
}

function hasBareTopLevelText(text: string, from: number, to: number): boolean {
  for (let i = from; i < to; i += 1) {
    const ch = text[i];
    if (ch !== " " && ch !== "\t" && ch !== "\n" && ch !== "\r") {
      return true;
    }
  }
  return false;
}

function closeActiveShieldProp(
  prop: ShieldActiveProp,
  closeEnd: number,
  state: ShieldBuilderState
): void {
  prop.depth -= 1;
  if (prop.depth > 0) {
    return;
  }
  state.pendingShields.push({
    openStart: prop.openStart,
    closeEnd,
  });
  if (prop.sawDeferredToolClose || state.awaitingOuterClose) {
    state.awaitingOuterClose = true;
    state.childTagDepth = 0;
    state.lastOutsideTagEnd = closeEnd;
  }
  state.activeProp = null;
}

function stepShieldInsideProp(
  tok: Exclude<TagToken, { kind: "eof" } | { kind: "special" }>,
  toolName: string,
  state: ShieldBuilderState
): void {
  const prop = state.activeProp;
  if (!prop) {
    return;
  }
  if (tok.name === prop.name) {
    if (tok.kind === "close") {
      closeActiveShieldProp(prop, tok.nextPos, state);
    } else if (!tok.selfClosing) {
      prop.depth += 1;
    }
    return;
  }
  if (tok.name !== toolName) {
    return;
  }
  if (tok.kind === "open") {
    if (tok.selfClosing) {
      return;
    }
    if (prop.sawDeferredToolClose || state.awaitingOuterClose) {
      resetPendingShields(state, 1);
    } else {
      prop.nestedToolDepth += 1;
    }
    return;
  }
  if (prop.nestedToolDepth > 0) {
    prop.nestedToolDepth -= 1;
  } else {
    prop.sawDeferredToolClose = true;
  }
}

function stepShieldToolTag(
  tok: Exclude<TagToken, { kind: "eof" } | { kind: "special" }>,
  state: ShieldBuilderState
): void {
  if (tok.kind === "open") {
    if (tok.selfClosing) {
      if (state.awaitingOuterClose && state.childTagDepth === 0) {
        state.lastOutsideTagEnd = tok.nextPos;
      }
      return;
    }
    if (state.awaitingOuterClose) {
      resetPendingShields(state, 1);
      return;
    }
    state.toolDepth += 1;
    if (state.toolDepth === 1) {
      state.pendingShields = [];
    }
    return;
  }
  if (state.toolDepth === 1) {
    for (const pending of state.pendingShields) {
      state.matchedCloseEnd.set(pending.openStart, pending.closeEnd);
    }
    resetPendingShields(state, 0);
  } else if (state.toolDepth > 1) {
    state.toolDepth -= 1;
  }
}

function stepShieldDeferredSibling(
  tok: Exclude<TagToken, { kind: "eof" } | { kind: "special" }>,
  state: ShieldBuilderState
): void {
  if (tok.kind === "open") {
    if (!tok.selfClosing) {
      state.childTagDepth += 1;
    } else if (state.childTagDepth === 0) {
      state.lastOutsideTagEnd = tok.nextPos;
    }
    return;
  }
  if (state.childTagDepth > 0) {
    state.childTagDepth -= 1;
    if (state.childTagDepth === 0) {
      state.lastOutsideTagEnd = tok.nextPos;
    }
    return;
  }
  resetPendingShields(state, 0);
}

function stepShieldOutsideProp(
  text: string,
  tok: Exclude<TagToken, { kind: "eof" } | { kind: "special" }>,
  toolName: string,
  stringProps: ReadonlySet<string>,
  state: ShieldBuilderState
): void {
  if (
    state.awaitingOuterClose &&
    state.childTagDepth === 0 &&
    hasBareTopLevelText(text, state.lastOutsideTagEnd, tok.start)
  ) {
    resetPendingShields(state, 0);
  }
  if (tok.name === toolName) {
    stepShieldToolTag(tok, state);
    return;
  }
  if (
    state.toolDepth === 1 &&
    state.childTagDepth === 0 &&
    tok.kind === "open" &&
    !tok.selfClosing &&
    stringProps.has(tok.name)
  ) {
    state.activeProp = {
      name: tok.name,
      openStart: tok.start,
      depth: 1,
      nestedToolDepth: 0,
      sawDeferredToolClose: false,
    };
    return;
  }
  if (state.awaitingOuterClose) {
    stepShieldDeferredSibling(tok, state);
  }
}

/**
 * Single-pass O(N) pre-index of top-level string-property elements whose body
 * may safely shield literal `</toolName>` text inside the same tool call.
 * Rejects shielding whenever a new `<toolName>` opener or bare top-level prose
 * intervenes before the call's real closing `</toolName>`.
 */
export function buildMatchedStringPropEnds(
  text: string,
  toolName: string,
  stringProps: ReadonlySet<string>
): Map<number, number> {
  const state: ShieldBuilderState = {
    activeProp: null,
    awaitingOuterClose: false,
    childTagDepth: 0,
    lastOutsideTagEnd: 0,
    matchedCloseEnd: new Map<number, number>(),
    pendingShields: [],
    toolDepth: 0,
  };
  let pos = 0;

  while (pos < text.length) {
    const prevPos = pos;
    const tok = nextTagToken(text, pos);
    if (tok.kind === "eof") {
      break;
    }
    pos = tok.nextPos;
    if (tok.kind === "special") {
      if (state.awaitingOuterClose && state.childTagDepth === 0) {
        const lt = text.indexOf("<", prevPos);
        if (
          lt === -1 ||
          tok.nextPos === lt + 1 ||
          hasBareTopLevelText(text, state.lastOutsideTagEnd, lt)
        ) {
          resetPendingShields(state, 0);
        } else {
          state.lastOutsideTagEnd = tok.nextPos;
        }
      }
      continue;
    }
    if (state.activeProp === null) {
      stepShieldOutsideProp(text, tok, toolName, stringProps, state);
    } else {
      stepShieldInsideProp(tok, toolName, state);
    }
  }

  return state.matchedCloseEnd;
}

export function getShieldedStringPropEnd(
  matchedCloseEnd: Map<number, number> | null,
  stringProps: ReadonlySet<string> | null | undefined,
  openDepth: number,
  tok: TagToken
): number | undefined {
  if (
    !(
      matchedCloseEnd &&
      openDepth === 1 &&
      tok.kind === "open" &&
      !tok.selfClosing &&
      stringProps?.has(tok.name)
    )
  ) {
    return undefined;
  }
  return matchedCloseEnd.get(tok.start);
}
