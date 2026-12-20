import assert from "node:assert/strict";
import { describe, test } from "node:test";

import {
  countOf, exactCost, listRate, percent, percentDelta,
} from "../../packages/forms/src/contract.js";
import {
  aggregateEnvelope, knownSection, makeError, makeNotice, makeUnknown,
  partialSection, unknownSection, validateViewEnvelope,
} from "../../packages/forms/src/envelope.js";
import { validateMessageParams } from "../../packages/forms/src/messages.js";

const OPTS = {
  asOfMs: 1000, generatedAtMs: 1000,
  provenance: { sourceKinds: ["sidecar"] as const },
};

describe("forms DTO value types", () => {
  test("money/percent are unit strings, never numbers or floats", () => {
    assert.deepEqual(exactCost(42n), { unit: "exact_scaled_usd", value: "42" });
    assert.deepEqual(percent("100000000"), { unit: "percent_scaled", value: "100000000" });
    assert.deepEqual(percentDelta(-5n), { unit: "percentage_points_scaled", value: "-5" });
    assert.deepEqual(listRate(10n, "seconds"), {
      unit: "list_USD_micros_per_million", perUnit: "seconds", value: "10",
    });
    assert.equal(countOf(7), "7");
    assert.throws(() => exactCost(-1n));
    assert.throws(() => exactCost("01"));
    assert.throws(() => exactCost("1.5"));
    assert.throws(() => percentDelta("-0"));
    assert.throws(() => countOf(1.5));
    assert.throws(() => listRate(1n, "bogus" as never));
  });
});

describe("forms envelope invariants", () => {
  test("known carries data and omits unknown/error", () => {
    const s = knownSection({ a: 1 }, OPTS);
    assert.equal(s.completeness, "known");
    assert.equal(validateViewEnvelope(s), true);
  });
  test("partial needs nonempty unknown and usable data", () => {
    const s = partialSection({ a: 1 }, [makeUnknown("facts", "insufficient_evidence")], OPTS);
    assert.equal(validateViewEnvelope(s), true);
    assert.throws(() => partialSection({ a: 1 }, [], OPTS));
  });
  test("unknown omits data and needs reasons", () => {
    const s = unknownSection([makeUnknown("view", "request_failed")], {
      ...OPTS, error: makeError("invalid_selector", { field: "section" }),
    });
    assert.equal("data" in s, false);
    assert.equal(validateViewEnvelope(s), true);
    assert.throws(() => unknownSection([], OPTS));
  });
  test("outer aggregation: all known -> known; mixed -> partial; none usable -> unknown without data", () => {
    const k = knownSection({ a: 1 }, OPTS);
    const p = partialSection({ b: 2 }, [makeUnknown("tokens", "insufficient_evidence")], OPTS);
    const u = unknownSection([makeUnknown("source", "no_source")], OPTS);
    const all = aggregateEnvelope({ x: 1 }, [k], OPTS);
    assert.equal(all.completeness, "known");
    assert.equal(validateViewEnvelope(all), true);
    const mixed = aggregateEnvelope({ x: 1 }, [p, u], OPTS);
    assert.equal(mixed.completeness, "partial");
    assert.deepEqual(mixed.unknown?.map((x) => x.code).sort(), ["source", "tokens"]);
    assert.equal(mixed.error, undefined);
    const none = aggregateEnvelope({ x: 1 }, [u], OPTS);
    assert.equal(none.completeness, "unknown");
    assert.equal("data" in none, false);
    assert.equal(validateViewEnvelope(none), true);
  });
  test("failed request at section scope carries error + request_failed reason", () => {
    const s = unknownSection([makeUnknown("sidecar", "request_failed")], {
      ...OPTS, error: makeError("sidecar_missing"),
    });
    assert.equal(s.error?.code, "sidecar_missing");
    assert.equal(validateViewEnvelope(s), true);
  });
});

describe("forms message table", () => {
  test("closed shapes: params must match the table exactly", () => {
    assert.equal(validateMessageParams("error", "invalid_selector", "error.invalid_selector", { field: "section" }), true);
    assert.equal(validateMessageParams("error", "invalid_selector", "error.invalid_selector", { field: "/etc/passwd" }), false);
    assert.equal(validateMessageParams("error", "invalid_selector", "error.invalid_selector", {}), false);
    assert.equal(validateMessageParams("error", "invalid_selector", "error.invalid_selector", { field: "section", extra: "x" }), false);
    assert.equal(validateMessageParams("error", "sidecar_missing", "error.sidecar_missing", { field: "section" }), false);
    assert.equal(validateMessageParams("error", "not_found", "error.not_found", { resource: "spend_fact" }), true);
    assert.equal(validateMessageParams("error", "not_found", "error.not_found", { resource: "C:\\secret.db" }), false);
    assert.equal(validateMessageParams("notice", "observation_reset_passed", "notice.observation_reset_passed", { resetsAtMs: "123" }), true);
    assert.equal(validateMessageParams("notice", "observation_reset_passed", "notice.observation_reset_passed", { resetsAtMs: "12.5" }), false);
    assert.equal(validateMessageParams("unknown", "no_source", "unknown.no_source", undefined), true);
    assert.equal(validateMessageParams("unknown", "no_source", "unknown.no_source", { x: "1" }), false);
    assert.equal(validateMessageParams("error", "bogus", "error.bogus", undefined), false);
    assert.equal(validateMessageParams("error", "sidecar_missing", "notice.sidecar_missing", undefined), false);
  });
  test("builders refuse unregistered code/param combinations", () => {
    assert.throws(() => makeError("sidecar_missing", { field: "section" }));
    assert.throws(() => makeNotice("coverage_provisional", "warning", { count: "1" }));
    assert.throws(() => makeUnknown("facts", "not_recorded", { detail: "raw" }));
    assert.deepEqual(makeError("internal_error"), { code: "internal_error", messageKey: "error.internal_error" });
  });
});
