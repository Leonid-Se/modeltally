import assert from "node:assert/strict";
import { describe, test } from "node:test";

import { validateOptions } from "../../packages/opencode-plugin/src/options.js";

describe("validateOptions display keys", () => {
  test("defaults: observation mode, digits, 30s poll, host fallback off", () => {
    const v = validateOptions({});
    assert.ok(!("error" in v));
    if ("error" in v) return;
    assert.equal(v.mode, "observe");
    assert.equal(v.forcedObserve, false);
    assert.equal(v.indicatorStyle, "digits");
    assert.equal(v.indicatorPollSeconds, 30);
    assert.equal(v.indicatorHostFallback, false);
  });

  test("enforcement needs the experimental flag", () => {
    const forced = validateOptions({ mode: "warn" });
    assert.ok(!("error" in forced));
    if ("error" in forced) return;
    assert.equal(forced.mode, "observe");
    assert.equal(forced.forcedObserve, true);
    const allowed = validateOptions({ mode: "block", experimentalEnforcement: true });
    assert.ok(!("error" in allowed));
    if ("error" in allowed) return;
    assert.equal(allowed.mode, "block");
    assert.equal(allowed.forcedObserve, false);
    const bad = validateOptions({ experimentalEnforcement: "yes" });
    assert.ok("error" in bad);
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

  test("accepts a valid privacy policy; rejects invalid levels/groups", () => {
    const v = validateOptions({ privacy: { default: "shadow", groups: { TRN: "deny", UNK: "advise" } } });
    assert.ok(!("error" in v));
    if ("error" in v) return;
    assert.equal(v.privacy?.default, "shadow");
    assert.equal(v.privacy?.groups?.["TRN"], "deny");
    assert.equal(v.privacy?.groups?.["UNK"], "advise");
    const errOf = (raw: unknown) => {
      const r = validateOptions(raw);
      return "error" in r ? r.error : "";
    };
    assert.match(errOf({ privacy: { groups: { TRN: "allow" } } }), /privacy\.groups\.TRN/);
    assert.match(errOf({ privacy: { groups: { NOPE: "deny" } } }), /privacy\.groups/);
    assert.match(errOf({ privacy: "deny" }), /privacy must be an object/);
  });

  test("unknown keys still rejected (union set is closed)", () => {
    const v = validateOptions({ nope: 1 });
    assert.ok("error" in v);
  });
});
