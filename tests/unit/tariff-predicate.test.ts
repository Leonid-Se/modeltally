import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { evaluateTariffPredicate, parseTariffPredicate } from "../../src/core/tariff-predicate.js";

describe("bounded dated tariff predicates", () => {
  test("all and any preserve unknown without hiding decisive values", () => {
    const p = (op: "all" | "any", value: boolean) => parseTariffPredicate({
      op, args: [
        { op: "eq", field: "present", value },
        { op: "eq", field: "missing", value: true },
      ],
    });
    assert.equal(evaluateTariffPredicate(p("all", false), { present: true }), false);
    assert.equal(evaluateTariffPredicate(p("all", true), { present: true }), "unknown");
    assert.equal(evaluateTariffPredicate(p("any", true), { present: true }), true);
    assert.equal(evaluateTariffPredicate(p("any", false), { present: true }), "unknown");
  });

  test("rejects unsupported operators, extra fields and excessive depth", () => {
    assert.throws(() => parseTariffPredicate({ op: "eval", code: "true" }));
    assert.throws(() => parseTariffPredicate({ op: "eq", field: "x", value: 1, code: "x" }));
    let node: unknown = { op: "eq", field: "x", value: null };
    for (let i = 0; i < 40; i++) node = { op: "not", arg: node };
    assert.throws(() => parseTariffPredicate(node), /complexity/);
  });
});
