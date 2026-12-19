import assert from "node:assert/strict";
import { describe, test } from "node:test";

import { computeRecommendations } from "../../src/core/recommend.js";
import type { StoredOutcome } from "../../src/core/ports.js";

const NOW = 1_700_000_000_000;
let seq = 0;

function outcome(partial: Partial<StoredOutcome>): StoredOutcome {
  seq += 1;
  return {
    id: `id-${seq}` as StoredOutcome["id"],
    recordedAtMs: NOW - 1000,
    providerId: "opencode-go",
    modelId: "muse-ember-1.1-free",
    verdict: "success",
    source: "manual",
    ...partial,
  };
}

describe("computeRecommendations", () => {
  test("two recent successes advise; one success stays shadow", () => {
    const two = computeRecommendations(
      [outcome({}), outcome({})],
      NOW,
    );
    assert.equal(two.groups[0]?.status, "advise");
    const one = computeRecommendations([outcome({})], NOW);
    assert.equal(one.groups[0]?.status, "shadow");
  });

  test("equal-ranked groups keep a deterministic order across input order", () => {
    const pair = (variant: string) => [outcome({ variant }), outcome({ variant })];
    const a = computeRecommendations([...pair("b"), ...pair("a")], NOW);
    const b = computeRecommendations([...pair("a"), ...pair("b")], NOW);
    assert.deepEqual(a.groups.map((g) => g.variant), b.groups.map((g) => g.variant));
    assert.deepEqual(a.groups.map((g) => g.variant), ["a", "b"]);
  });

  test("zero effective weight never advises (all weights rounded away)", () => {
    const old = NOW - 2000 * 86400_000;
    const r = computeRecommendations(
      [outcome({ recordedAtMs: old }), outcome({ recordedAtMs: old })],
      NOW,
    );
    assert.equal(r.groups[0]?.successes, 2);
    assert.equal(r.groups[0]?.effectiveTotalScaled, "0");
    assert.equal(r.groups[0]?.status, "shadow");
  });

  test("latest verdict per (device,message,signal) wins", () => {
    const r = computeRecommendations(
      [
        outcome({ messageId: "m1", signal: "manual_mark", verdict: "success" }),
        outcome({ messageId: "m1", signal: "manual_mark", verdict: "failure" }),
      ],
      NOW,
    );
    assert.equal(r.groups[0]?.total, 1);
    assert.equal(r.groups[0]?.successes, 1);
    assert.equal(r.groups[0]?.failures, 0);
  });

  test("manual mark supersedes automatic evidence for the same message", () => {
    const r = computeRecommendations(
      [
        outcome({ messageId: "m1", source: "manual", signal: "manual_mark", verdict: "success" }),
        outcome({ messageId: "m1", source: "automatic", signal: "auto_rework", verdict: "failure" }),
        outcome({ source: "manual", verdict: "success" }),
      ],
      NOW,
    );
    const g = r.groups[0];
    assert.equal(g?.sources.manual, 2);
    assert.equal(g?.sources.automatic, 0);
    assert.equal(g?.status, "advise");
  });

  test("untagged automatic failures survive a task-class filter as their own aggregate", () => {
    const outcomes = [
      outcome({ source: "automatic", signal: "auto_repeat_request", verdict: "failure", messageId: "a1" }),
      outcome({ source: "automatic", signal: "auto_tool_error", verdict: "failure", messageId: "a2" }),
      outcome({ source: "manual", verdict: "success", taskClass: "coding" }),
      outcome({ source: "manual", verdict: "success", taskClass: "coding" }),
    ];
    const filtered = computeRecommendations(outcomes, NOW, { taskClass: "coding" });
    assert.equal(filtered.groups.length, 1);
    assert.equal(filtered.groups[0]?.taskClass, "coding");
    assert.equal(filtered.groups[0]?.status, "advise");
    assert.equal(filtered.untaggedFailures.length, 1);
    assert.equal(filtered.untaggedFailures[0]?.failures, 2);
    assert.equal(filtered.untaggedFailures[0]?.providerId, "opencode-go");
    // Unfiltered: untagged group also appears in groups (legacy behaviour).
    const all = computeRecommendations(outcomes, NOW);
    assert.equal(all.groups.length, 2);
    assert.equal(all.untaggedFailures[0]?.failures, 2);
  });

  test("manualOnly drops automatic outcomes and the untagged aggregate", () => {
    const r = computeRecommendations(
      [
        outcome({ source: "automatic", signal: "auto_rework", verdict: "failure", messageId: "a1" }),
        outcome({ source: "manual", verdict: "success" }),
      ],
      NOW,
      { manualOnly: true },
    );
    assert.equal(r.untaggedFailures.length, 0);
    assert.equal(r.groups[0]?.sources.automatic, 0);
  });

  test("automatic-only evidence stays shadow with noPositiveEvidence", () => {
    const r = computeRecommendations(
      [outcome({ source: "automatic", signal: "auto_rework", verdict: "failure", messageId: "a1" })],
      NOW,
    );
    assert.equal(r.groups[0]?.status, "shadow");
    assert.equal(r.groups[0]?.noPositiveEvidence, true);
  });
});
