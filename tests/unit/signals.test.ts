import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { describe, test } from "node:test";

import { asDeviceId } from "../../src/domain/identity.js";
import {
  computeAutoSignals,
  hmacUserText,
  MAX_USER_TEXT,
  normalizeUserText,
  userTextFeatures,
  type ToolStats,
} from "../../src/core/signals.js";
import type {
  AssistantSignalFact,
  UserMessageFact,
} from "../../src/core/ports.js";

const DEVICE = asDeviceId("01ARZ3NDEKTSV4RRFFQ69G5FAV");
const SECRET = "ab".repeat(32);
const T0 = Date.UTC(2026, 0, 5, 12);

function mkUser(
  messageId: string,
  seq: number,
  timeCreatedMs: number,
  text: string,
  extra?: Partial<UserMessageFact>,
): UserMessageFact {
  const f = userTextFeatures(text);
  return {
    deviceId: DEVICE,
    messageId,
    sessionId: "sess",
    seq,
    timeCreatedMs,
    timeUpdatedMs: timeCreatedMs,
    textHash: hmacUserText(SECRET, text),
    wordCount: f.wordCount,
    charLen: f.charLen,
    reworkMarker: f.reworkMarker,
    stopContinuation: f.stopContinuation,
    preForkCopy: false,
    ...extra,
  };
}

function mkAssistant(
  messageId: string,
  seq: number,
  timeCreatedMs: number,
  extra?: Partial<AssistantSignalFact>,
): AssistantSignalFact {
  return {
    messageId,
    sessionId: "sess",
    sourceType: "assistant",
    revoked: false,
    seq,
    timeCreatedMs,
    providerId: "opencode-go",
    modelId: "glm-5.3",
    preForkCopy: false,
    ...extra,
  };
}

const LONG_A = "please refactor the billing module and add proper tests for it";
const LONG_B = "now update the deployment pipeline and document the rollback steps";

describe("auto signals (v1 rules)", () => {
  test("exact repeat of a long request within 2h fires on the previous turn's last assistant", () => {
    const { drafts } = computeAutoSignals({
      deviceId: DEVICE,
      userMessages: [
        mkUser("u1", 1, T0, LONG_A),
        mkUser("u2", 3, T0 + 120_000, LONG_A),
      ],
      assistantMessages: [
        mkAssistant("a1", 2, T0 + 60_000),
        mkAssistant("a2", 4, T0 + 180_000),
      ],
      toolStatsByMessage: new Map(),
    });
    assert.equal(drafts.length, 1);
    assert.equal(drafts[0]?.signal, "auto_repeat_request");
    assert.equal(drafts[0]?.messageId, "a1");
    assert.equal(drafts[0]?.eventAtMs, T0 + 120_000);
    assert.equal(drafts[0]?.verdict, "failure");
  });

  test("short continuations never count as repeats; long repeats outside the window nor negative gaps do not fire", () => {
    const short = computeAutoSignals({
      deviceId: DEVICE,
      userMessages: [mkUser("u1", 1, T0, "ok"), mkUser("u2", 3, T0 + 60_000, "ok")],
      assistantMessages: [mkAssistant("a1", 2, T0 + 30_000)],
      toolStatsByMessage: new Map(),
    });
    assert.equal(short.drafts.length, 0);

    const late = computeAutoSignals({
      deviceId: DEVICE,
      userMessages: [
        mkUser("u1", 1, T0, LONG_A),
        mkUser("u2", 3, T0 + 3 * 3600_000, LONG_A),
      ],
      assistantMessages: [mkAssistant("a1", 2, T0 + 60_000)],
      toolStatsByMessage: new Map(),
    });
    assert.equal(late.drafts.length, 0);

    const skewed = computeAutoSignals({
      deviceId: DEVICE,
      userMessages: [
        mkUser("u1", 1, T0, LONG_A),
        mkUser("u2", 3, T0 + 30_000, LONG_A),
      ],
      assistantMessages: [mkAssistant("a1", 2, T0 + 120_000)],
      toolStatsByMessage: new Map(),
    });
    assert.equal(skewed.drafts.length, 0);
  });

  test("rework marker at the start within 30min fires; the same words mid-text do not", () => {
    const fired = computeAutoSignals({
      deviceId: DEVICE,
      userMessages: [
        mkUser("u1", 1, T0, LONG_A),
        mkUser("u2", 3, T0 + 300_000, "переделай это полностью, результат неверный"),
      ],
      assistantMessages: [mkAssistant("a1", 2, T0 + 60_000)],
      toolStatsByMessage: new Map(),
    });
    assert.deepEqual(fired.drafts.map((d) => d.signal), ["auto_rework"]);
    assert.equal(fired.drafts[0]?.messageId, "a1");

    const midText = computeAutoSignals({
      deviceId: DEVICE,
      userMessages: [
        mkUser("u1", 1, T0, LONG_A),
        mkUser("u2", 3, T0 + 300_000, "actually please redo this part later when free"),
      ],
      assistantMessages: [mkAssistant("a1", 2, T0 + 60_000)],
      toolStatsByMessage: new Map(),
    });
    assert.equal(midText.drafts.length, 0);
  });

  test("tool-error rule: at least 2 errors and errors>completed; single recovered errors stay silent", () => {
    const stats = new Map<string, ToolStats>([
      ["a1", { completed: 1, errors: 2 }],
      ["a2", { completed: 0, errors: 1 }],
      ["a3", { completed: 3, errors: 3 }],
    ]);
    const { drafts } = computeAutoSignals({
      deviceId: DEVICE,
      userMessages: [
        mkUser("u1", 1, T0, LONG_A),
        mkUser("u2", 5, T0 + 10 * 3600_000, LONG_B),
        mkUser("u3", 9, T0 + 20 * 3600_000, "third completely different long request here"),
      ],
      assistantMessages: [
        mkAssistant("a1", 2, T0 + 60_000),
        mkAssistant("a2", 6, T0 + 10 * 3600_000 + 60_000),
        mkAssistant("a3", 10, T0 + 20 * 3600_000 + 60_000),
      ],
      toolStatsByMessage: stats,
    });
    assert.deepEqual(
      drafts.map((d) => [d.signal, d.messageId]),
      [["auto_tool_error", "a1"]],
    );
  });

  test("auto_steps is deferred in v1: heavy turns produce step totals but no outcome", () => {
    const { drafts, turnStepTotals } = computeAutoSignals({
      deviceId: DEVICE,
      userMessages: [mkUser("u1", 1, T0, LONG_A)],
      assistantMessages: [mkAssistant("a1", 2, T0 + 60_000)],
      toolStatsByMessage: new Map([["a1", { completed: 100, errors: 0 }]]),
    });
    assert.equal(drafts.length, 0);
    assert.deepEqual(turnStepTotals, [100]);
  });

  test("pre-fork copies are excluded from turn building", () => {
    const { drafts } = computeAutoSignals({
      deviceId: DEVICE,
      userMessages: [
        mkUser("u1", 1, T0, LONG_A, { preForkCopy: true }),
        mkUser("u2", 3, T0 + 120_000, LONG_A),
      ],
      assistantMessages: [
        mkAssistant("a1", 2, T0 + 60_000, { preForkCopy: true }),
        mkAssistant("a2", 4, T0 + 180_000),
      ],
      toolStatsByMessage: new Map(),
    });
    assert.equal(drafts.length, 0);
  });

  test("compaction and revoked assistants cannot become turn targets or tool-error signals", () => {
    const result = computeAutoSignals({
      deviceId: DEVICE,
      userMessages: [
        mkUser("u1", 1, T0, LONG_A),
        mkUser("u2", 4, T0 + 120_000, LONG_A),
      ],
      assistantMessages: [
        mkAssistant("a1", 2, T0 + 30_000),
        mkAssistant("c1", 3, T0 + 60_000, { sourceType: "compaction" }),
        mkAssistant("revoked", 5, T0 + 180_000, { revoked: true }),
      ],
      toolStatsByMessage: new Map([
        ["c1", { completed: 0, errors: 3 }],
        ["revoked", { completed: 0, errors: 3 }],
      ]),
    });
    assert.deepEqual(
      result.drafts.map((draft) => [draft.signal, draft.messageId]),
      [["auto_repeat_request", "a1"]],
    );
  });

  test("normalization and HMAC: variants hash equal, secret matters, no bare sha256", () => {
    assert.equal(normalizeUserText("  Hello   WORLD\n"), "hello world");
    const a = hmacUserText(SECRET, normalizeUserText("Hello world"));
    const b = hmacUserText(SECRET, normalizeUserText("  hello   world "));
    const c = hmacUserText("cd".repeat(32), normalizeUserText("Hello world"));
    assert.equal(a, b);
    assert.notEqual(a, c);
    const bare = createHash("sha256").update("hello world").digest("hex");
    assert.notEqual(a, bare);
  });
});

describe("bounded and deterministic signal inputs", () => {
  test("features never carry the prompt and oversized text is bounded", () => {
    const f = userTextFeatures("x ".repeat(100_000));
    assert.equal("normalized" in f, false);
    assert.ok(f.charLen <= MAX_USER_TEXT);
  });

  test("rework markers match a whole word, not a prefix", () => {
    assert.equal(userTextFeatures("не то").reworkMarker, true);
    assert.equal(userTextFeatures("не только это").reworkMarker, false);
  });

  test("HMAC secret must be 32 hex bytes", () => {
    assert.throws(() => hmacUserText("", "x"), /HMAC secret/);
    assert.throws(() => hmacUserText("abcd", "x"), /HMAC secret/);
    assert.throws(() => hmacUserText("zz".repeat(32), "x"), /HMAC secret/);
    assert.equal(hmacUserText(SECRET, "x").length, 64);
  });

  test("session input order does not change the output", () => {
    const users = [
      mkUser("u-b", 1, T0, "hello", { sessionId: "b" }),
      mkUser("u-a", 1, T0, "hello", { sessionId: "a" }),
    ];
    const assistants = [
      mkAssistant("a-b", 2, T0 + 1000, { sessionId: "b" }),
      mkAssistant("a-a", 2, T0 + 1000, { sessionId: "a" }),
    ];
    const stats = new Map<string, ToolStats>([
      ["a-b", { completed: 1, errors: 0 }],
      ["a-a", { completed: 3, errors: 0 }],
    ]);
    const run = (u: UserMessageFact[], a: AssistantSignalFact[]) =>
      computeAutoSignals({ deviceId: DEVICE, userMessages: u, assistantMessages: a, toolStatsByMessage: stats });
    assert.deepEqual(run(users, assistants).turnStepTotals, [3, 1]);
    assert.deepEqual(run([...users].reverse(), [...assistants].reverse()).turnStepTotals, [3, 1]);
  });
});
