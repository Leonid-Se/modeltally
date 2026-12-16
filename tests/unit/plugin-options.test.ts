import assert from "node:assert/strict";
import { describe, test } from "node:test";

import { validateOptions } from "../../packages/opencode-plugin/src/options.js";

describe("validateOptions display keys", () => {
  test("defaults: digits, 30s poll, host fallback off", () => {
    const v = validateOptions({});
    assert.ok(!("error" in v));
    if ("error" in v) return;
    assert.equal(v.indicatorStyle, "digits");
    assert.equal(v.indicatorPollSeconds, 30);
    assert.equal(v.indicatorHostFallback, false);
  });

  test("accepts display keys alongside gate keys", () => {
    const v = validateOptions({ mode: "observe", indicatorStyle: "digits", indicatorPollSeconds: 60, indicatorHostFallback: true });
    assert.ok(!("error" in v));
    if ("error" in v) return;
    assert.equal(v.indicatorStyle, "digits");
    assert.equal(v.indicatorPollSeconds, 60);
    assert.equal(v.indicatorHostFallback, true);
    assert.equal(v.mode, "observe");
  });

  test("rejects invalid display values", () => {
    const errOf = (raw: unknown) => {
      const v = validateOptions(raw);
      return "error" in v ? v.error : "";
    };
    assert.match(errOf({ indicatorStyle: "sparkle" }), /indicatorStyle/);
    assert.match(errOf({ indicatorStyle: "ring" }), /indicatorStyle/); // ring arrives with a renderer (D4)
    assert.match(errOf({ indicatorPollSeconds: 5 }), /indicatorPollSeconds/);
    assert.match(errOf({ indicatorHostFallback: "yes" }), /indicatorHostFallback/);
  });

  test("unknown keys still rejected (union set is closed)", () => {
    const v = validateOptions({ nope: 1 });
    assert.ok("error" in v);
  });
});
