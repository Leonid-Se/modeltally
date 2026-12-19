// Automatic outcome signals (v1, negative evidence only).
// Pure computation over stored facts: user-message features
// (HMAC hash + length/marker flags, never raw text), assistant
// message facts, and final-state tool-part counts read from the
// source at compute time. Approved design (with Savant's changes):
// docs/research/auto-signals-design.md.

import { createHmac } from "node:crypto";
import type { DeviceId } from "../domain/identity.js";
import type {
  AssistantSignalFact,
  UserMessageFact,
} from "./ports.js";

export const AUTO_SIGNAL_CONFIG = {
  /** Exact-repeat window after the previous turn ended. */
  repeatWindowMs: 2 * 3600_000,
  /** Rework-marker window after the previous turn ended. */
  reworkWindowMs: 30 * 60_000,
  /** Repeat requires at least this many words OR this many chars. */
  repeatMinWords: 5,
  repeatMinChars: 30,
  /** Turn tool-call count considered for auto_steps (deferred, see below). */
  stepsTurnThreshold: 40,
  /**
   * auto_steps is NOT emitted in v1: 40 tool calls is normal work
   * for a complex task, and no calibrated threshold exists yet.
   * Turn step totals are still computed for calibration reports.
   */
  stepsSignalEnabled: false,
} as const;

/**
 * Strong correction markers, matched against the normalized text
 * START (first 40 chars). Deliberately narrow: generic prompts like
 * "again"/"ещё раз" usually open a new legitimate task.
 */
export const REWORK_MARKERS_V1: readonly string[] = [
  "redo",
  "redo it",
  "fix it",
  "try again",
  "переделай",
  "исправь",
  "не то",
];

/** Short continuations that are normal dialogue, never repeats. */
export const STOP_CONTINUATIONS_V1: ReadonlySet<string> = new Set([
  "ok",
  "okay",
  "да",
  "ага",
  "yes",
  "no",
  "нет",
  "continue",
  "продолжай",
  "ещё",
  "еще",
  "дальше",
  "go on",
]);

/** Bound on user text we copy and split; longer input is truncated. */
export const MAX_USER_TEXT = 64 * 1024;

/** Lowercase, trim, collapse whitespace. Deterministic across runs. */
export function normalizeUserText(text: string): string {
  return text.slice(0, MAX_USER_TEXT).toLowerCase().trim().replace(/\s+/g, " ");
}

export interface UserTextFeatures {
  readonly wordCount: number;
  readonly charLen: number;
  readonly reworkMarker: boolean;
  readonly stopContinuation: boolean;
}

/** Marker at the start of the prefix, as a whole word/phrase. */
function startsWithMarker(prefix: string, marker: string): boolean {
  if (!prefix.startsWith(marker)) return false;
  const next = prefix.charAt(marker.length);
  return next === "" || !/[\p{L}\p{N}]/u.test(next);
}

export function userTextFeatures(text: string): UserTextFeatures {
  const normalized = normalizeUserText(text);
  const prefix = normalized.slice(0, 40);
  return {
    // The normalized text stays local: features never carry the prompt.
    wordCount: normalized === "" ? 0 : normalized.split(" ").length,
    charLen: normalized.length,
    reworkMarker: REWORK_MARKERS_V1.some((m) => startsWithMarker(prefix, m)),
    stopContinuation: STOP_CONTINUATIONS_V1.has(normalized),
  };
}

/**
 * HMAC-SHA256 of the normalized text under the device-local secret.
 * A bare hash of short user texts is a dictionary-attackable
 * pseudonym; the HMAC key never leaves the device (meta table,
 * excluded from exports).
 */
export function hmacUserText(secretHex: string, text: string): string {
  // Buffer.from(..., "hex") silently accepts short/malformed keys; a
  // weak HMAC key is worse than an explicit failure.
  if (!/^[0-9a-f]{64}$/.test(secretHex)) {
    throw new RangeError("signals: HMAC secret must be 32 bytes of lowercase hex");
  }
  return createHmac("sha256", Buffer.from(secretHex, "hex"))
    .update(normalizeUserText(text))
    .digest("hex");
}

export interface SignalDraft {
  readonly messageId: string;
  readonly sessionId: string;
  readonly providerId: string;
  readonly modelId: string;
  readonly variant?: string;
  readonly verdict: "failure";
  readonly signal:
    | "auto_repeat_request"
    | "auto_rework"
    | "auto_tool_error";
  /** Event time (triggering user message, or the message itself). */
  readonly eventAtMs: number;
}

export interface ToolStats {
  readonly completed: number;
  readonly errors: number;
}

interface Turn {
  readonly user: UserMessageFact | undefined;
  readonly assistants: AssistantSignalFact[];
  toolCalls: number;
}

function compareEvents(
  a: { seq: number; timeCreatedMs: number; messageId: string },
  b: { seq: number; timeCreatedMs: number; messageId: string },
): number {
  return (
    a.seq - b.seq ||
    a.timeCreatedMs - b.timeCreatedMs ||
    (a.messageId < b.messageId ? -1 : a.messageId > b.messageId ? 1 : 0)
  );
}

/**
 * Build turns per session from stored facts and apply the v1
 * rules. Pre-fork copies are excluded (same guard as the facts
 * view). Deterministic: same facts always yield the same drafts.
 */
export function computeAutoSignals(input: {
  readonly deviceId: DeviceId;
  readonly userMessages: readonly UserMessageFact[];
  readonly assistantMessages: readonly AssistantSignalFact[];
  readonly toolStatsByMessage: ReadonlyMap<string, ToolStats>;
}): {
  readonly drafts: SignalDraft[];
  readonly turnStepTotals: readonly number[];
} {
  const toolCallsOf = (messageId: string): number => {
    const s = input.toolStatsByMessage.get(messageId);
    return s === undefined ? 0 : s.completed + s.errors;
  };

  const sessions = new Map<string, Turn[]>();
  const bySession = new Map<
    string,
    { users: UserMessageFact[]; assistants: AssistantSignalFact[] }
  >();
  for (const u of input.userMessages) {
    if (u.preForkCopy) continue;
    const list = bySession.get(u.sessionId) ?? { users: [], assistants: [] };
    list.users.push(u);
    bySession.set(u.sessionId, list);
  }
  for (const a of input.assistantMessages) {
    if (a.preForkCopy || a.revoked || a.sourceType !== "assistant") continue;
    const list = bySession.get(a.sessionId) ?? { users: [], assistants: [] };
    list.assistants.push(a);
    bySession.set(a.sessionId, list);
  }
  for (const [sessionId, { users, assistants }] of bySession) {
    const events: Array<
      | { kind: "user"; user: UserMessageFact }
      | { kind: "assistant"; assistant: AssistantSignalFact }
    > = [
      ...users.map((user) => ({ kind: "user" as const, user })),
      ...assistants.map((assistant) => ({ kind: "assistant" as const, assistant })),
    ].sort((x, y) =>
      compareEvents(
        x.kind === "user" ? x.user : x.assistant,
        y.kind === "user" ? y.user : y.assistant,
      ),
    );
    const turns: Turn[] = [];
    let current: Turn | undefined;
    for (const e of events) {
      if (e.kind === "user") {
        current = { user: e.user, assistants: [], toolCalls: 0 };
        turns.push(current);
      } else {
        if (current === undefined) {
          current = { user: undefined, assistants: [], toolCalls: 0 };
          turns.push(current);
        }
        current.assistants.push(e.assistant);
        current.toolCalls += toolCallsOf(e.assistant.messageId);
      }
    }
    sessions.set(sessionId, turns);
  }

  const drafts: SignalDraft[] = [];
  const turnStepTotals: number[] = [];
  const attributable = (a: AssistantSignalFact): a is AssistantSignalFact & { providerId: string; modelId: string } =>
    a.providerId !== undefined && a.modelId !== undefined;
  const push = (
    target: AssistantSignalFact,
    signal: SignalDraft["signal"],
    eventAtMs: number,
  ): void => {
    if (!attributable(target)) return;
    drafts.push({
      messageId: target.messageId,
      sessionId: target.sessionId,
      providerId: target.providerId,
      modelId: target.modelId,
      ...(target.variant !== undefined ? { variant: target.variant } : {}),
      verdict: "failure",
      signal,
      eventAtMs,
    });
  };

  // Session order from the input is not semantic: sort by id so equal
  // facts in another query order give identical drafts and totals.
  for (const [, turns] of [...sessions.entries()].sort(([a], [b]) => a.localeCompare(b))) {
    for (let i = 0; i < turns.length; i++) {
      const turn = turns[i] as Turn;
      turnStepTotals.push(turn.toolCalls);
      // auto_steps: deliberately not emitted in v1 (see config).
      for (const a of turn.assistants) {
        const stats = input.toolStatsByMessage.get(a.messageId);
        if (
          stats !== undefined &&
          stats.errors >= 2 &&
          stats.errors > stats.completed
        ) {
          push(a, "auto_tool_error", a.timeCreatedMs);
        }
      }
      if (i === 0) continue;
      const prev = turns[i - 1] as Turn;
      const user = turn.user;
      if (user === undefined || prev.user === undefined) continue;
      const prevLast = prev.assistants[prev.assistants.length - 1];
      if (prevLast === undefined) continue;
      const gapMs = user.timeCreatedMs - prevLast.timeCreatedMs;
      if (gapMs < 0) continue; // clock skew: never signal on negative gaps
      const isRepeat =
        user.textHash === prev.user.textHash &&
        !user.stopContinuation &&
        (user.wordCount >= AUTO_SIGNAL_CONFIG.repeatMinWords ||
          user.charLen >= AUTO_SIGNAL_CONFIG.repeatMinChars);
      if (isRepeat && gapMs <= AUTO_SIGNAL_CONFIG.repeatWindowMs) {
        push(prevLast, "auto_repeat_request", user.timeCreatedMs);
        continue;
      }
      if (
        user.reworkMarker &&
        user.textHash !== prev.user.textHash &&
        gapMs <= AUTO_SIGNAL_CONFIG.reworkWindowMs
      ) {
        push(prevLast, "auto_rework", user.timeCreatedMs);
      }
    }
  }
  return { drafts, turnStepTotals };
}
