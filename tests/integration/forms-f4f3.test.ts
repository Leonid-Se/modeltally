/* eslint-disable @typescript-eslint/no-explicit-any -- JSON envelope navigation in tests */
import assert from "node:assert/strict";
import { join } from "node:path";
import { describe, test } from "node:test";
import { openSidecar } from "../../src/adapters/sidecar/sidecar.js";
import { T0, DAY, RULE_IMPORTED, RULE_UNSUPPORTED, RULE_INVALID, RULE_CONFLICT_B, OBS_ID, tmpRoot, seedMain, seedDerived, seedAllHistory, seedInvalidWindows, startForms, getJson, assertNoSecrets } from "../helpers/formsSeed.js";

describe("F4 plan, windows and limits", () => {
  test("episodes, gaps, plan windows with pace, denominators, eras", async () => {
    const root = tmpRoot();
    const sidecarPath = join(root, "sidecar.db");
    seedMain(sidecarPath);
    const { started, readPort } = await startForms(sidecarPath);
    try {
      const plan = await getJson(started.origin,
        `/api/v1/plan?asOf=${new Date(T0 + DAY).toISOString()}`);
      assert.equal(plan.status, 200);
      assertNoSecrets(plan.body);
      const episodes = plan.env.data.episodes.data;
      assert.equal(episodes.length, 3);
      assert.equal(episodes[0].kind, "subscription");
      assert.equal(episodes[0].toMs, T0 + 10 * DAY);
      const gaps = plan.env.data.gaps.data;
      assert.ok(gaps.some((g: any) => g.fromMs === T0 + 10 * DAY && g.toMs === T0 + 20 * DAY));
      const windows = plan.env.data.windows.data;
      assert.equal(windows[0].basis, "plan");
      assert.equal(windows[0].spec.kind, "calendarMonthly");
      assert.equal("lengthMs" in windows[0].spec, false);
      const pace = windows[0].pace.data;
      assert.ok(pace.usedSharePercent !== undefined && pace.capUsedPercent !== undefined);
      const denoms = plan.env.data.denominators.data;
      const denomA = denoms.find((r: any) => r.model === "model-a");
      assert.equal(denomA.source, "episode_override");
      assert.equal(denomA.denominator.value, "20000000");
      const denomB = denoms.find((r: any) => r.model === "model-b");
      assert.equal(denomB.source, "missing");
      assert.equal("denominator" in denomB, false);
      const eras = plan.env.data.eras.data;
      assert.ok(eras.length > 0);
      assert.ok(eras.some((e: any) => e.counterfactualShare !== undefined));
      assert.ok(plan.env.data.eras.notices.some((n: any) => n.code === "counterfactual_excluded"));
    } finally {
      await started.close();
      readPort.close();
    }
  });

  test("derived windows without plan; all-history has no pace; invalid windows JSON is invalid block", async () => {
    const root = tmpRoot();
    const derivedPath = join(root, "derived.db");
    seedDerived(derivedPath);
    const d = await startForms(derivedPath);
    try {
      const plan = await getJson(d.started.origin, "/api/v1/plan");
      const windows = plan.env.data.windows.data;
      assert.ok(windows.some((w: any) => w.basis === "derived_from_provider_resetsAt"));
      const derived = windows.find((w: any) => w.basis === "derived_from_provider_resetsAt");
      assert.ok(derived.assumedFields.includes("lengthMs"));
      assert.ok(derived.observationId !== undefined);
    } finally {
      await d.started.close();
      d.readPort.close();
    }

    const histPath = join(root, "hist.db");
    seedAllHistory(histPath);
    const h = await startForms(histPath);
    try {
      const plan = await getJson(h.started.origin, "/api/v1/plan");
      const windows = plan.env.data.windows.data;
      assert.equal(windows[0].basis, "all_history_no_plan");
      assert.equal(plan.body.includes('"pace"'), false);
      assert.equal(plan.body.includes('"spec"'), false);
      assert.equal(plan.body.includes("resetsAtMs"), false);
    } finally {
      await h.started.close();
      h.readPort.close();
    }

    const invPath = join(root, "invalid.db");
    seedInvalidWindows(invPath);
    const inv = await startForms(invPath);
    try {
      const plan = await getJson(inv.started.origin, "/api/v1/plan");
      assert.equal(plan.env.data.windows.completeness, "unknown");
      assert.ok(plan.env.data.windows.unknown.some((u: any) =>
        u.code === "plan" && u.reason === "invalid_data"));
      assert.equal(plan.env.data.episodes.data.length, 1);
    } finally {
      await inv.started.close();
      inv.readPort.close();
    }
  });
});

describe("F3 rules and approval", () => {
  test("list filters, stored vs derived separation, free-form status never echoed", async () => {
    const root = tmpRoot();
    const sidecarPath = join(root, "sidecar.db");
    seedMain(sidecarPath);
    const { started, readPort } = await startForms(sidecarPath);
    try {
      const all = await getJson(started.origin, "/api/v1/rules");
      assert.equal(all.status, 200);
      assertNoSecrets(all.body);
      const items = all.env.data.items.data;
      assert.equal(items.length, 5);
      const unsupported = items.find((i: any) => i.id === RULE_UNSUPPORTED);
      assert.equal(unsupported.storedStatus, "unknown");
      const imported = items.find((i: any) => i.id === RULE_IMPORTED);
      assert.equal(imported.storedStatus, "imported_unverified");
      assert.equal(imported.derived.superseded, true);
      assert.equal(imported.derived.inEffect, true);
      const conflictB = items.find((i: any) => i.id === RULE_CONFLICT_B);
      assert.equal(conflictB.derived.conflict, true);

      const stored = await getJson(started.origin, "/api/v1/rules?stored=imported_unverified");
      assert.equal(stored.env.data.items.data.length, 2);
      const notInEffect = await getJson(started.origin, "/api/v1/rules?inEffect=false");
      assert.equal(notInEffect.env.data.items.data.length, 0);
      const badStored = await getJson(started.origin, "/api/v1/rules?stored=bogus");
      assert.equal(badStored.status, 400);
      assert.equal(badStored.env.error.params.field, "stored");
      const badTri = await getJson(started.origin, "/api/v1/rules?inEffect=maybe");
      assert.equal(badTri.status, 400);
      assert.equal(badTri.env.error.params.field, "inEffect");
    } finally {
      await started.close();
      readPort.close();
    }
  });

  test("detail: typed scope/value, evidence allowlist, approval eligibility", async () => {
    const root = tmpRoot();
    const sidecarPath = join(root, "sidecar.db");
    seedMain(sidecarPath);
    const { started, readPort } = await startForms(sidecarPath);
    try {
      const imported = await getJson(started.origin, `/api/v1/rules/${RULE_IMPORTED}`);
      assert.equal(imported.status, 200);
      assertNoSecrets(imported.body);
      const d = imported.env.data;
      assert.equal(d.format, "modeltally.tariff-rule.v1");
      assert.equal(d.scope.modelId, "model-b");
      assert.equal(d.value.data.factorScaled, "0");
      const refs = d.evidence.data;
      assert.deepEqual(refs[0], { kind: "observation", id: OBS_ID });
      assert.deepEqual(refs[1], { kind: "unknown" });
      // An active assertion already supersedes it: no approval command.
      assert.equal(d.approvalCommand, undefined);

      const eligibleSeed = await getJson(started.origin, `/api/v1/rules/${RULE_INVALID}`);
      assert.equal(eligibleSeed.env.data.format, "invalid");
      assert.equal(eligibleSeed.env.data.approvalCommand, undefined);
      assert.equal(eligibleSeed.env.data.value.completeness, "unknown");

      const unsupported = await getJson(started.origin, `/api/v1/rules/${RULE_UNSUPPORTED}`);
      assert.equal(unsupported.env.data.format, "unsupported");
      assert.equal(unsupported.env.data.value.completeness, "unknown");
      assert.equal(unsupported.env.data.approvalCommand, undefined);

      const missing = await getJson(started.origin, "/api/v1/rules/rule-absent-0000001");
      assert.equal(missing.status, 404);
      const badId = await getJson(started.origin, "/api/v1/rules/not%20valid");
      assert.equal(badId.status, 400);
      assert.equal(badId.env.error.params.field, "id");
    } finally {
      await started.close();
      readPort.close();
    }
  });

  test("eligible imported rule shows approval commands (no active superseder)", async () => {
    const root = tmpRoot();
    const sidecarPath = join(root, "sidecar.db");
    const opened = openSidecar(sidecarPath, { create: true });
    try {
      opened.database.transaction((tx) => {
        opened.store.insertRuleAssertion(tx, {
          id: RULE_IMPORTED, category: "multiplier",
          scopeJson: JSON.stringify({ providerId: "opencode-go", modelId: "model-a" }),
          valueJson: JSON.stringify({
            factorScaled: 5000,
            when: { op: "eq", field: "variant", value: "high" },
            rateOverrides: [{
              kind: "input", unit: "tokens",
              usdMicrosPerMillionTokens: "123", tierMinContextTokens: 0,
            }],
          }),
          effectiveFromMs: T0, recordedAtMs: T0, acceptedAtMs: T0 + 5,
          ruleFormat: "modeltally.tariff-rule.v1", interpreterStamp: "test-v1",
          evidenceJson: "[]", status: "imported_unverified",
        });
      });
    } finally {
      opened.database.close();
    }
    const { started, readPort } = await startForms(sidecarPath);
    try {
      const r = await getJson(started.origin, `/api/v1/rules/${RULE_IMPORTED}`);
      assert.equal(r.env.data.format, "modeltally.tariff-rule.v1");
      assert.equal(r.env.data.value.data.factorScaled, "5000");
      assert.equal(r.env.data.value.data.when.op, "eq");
      assert.equal(r.env.data.value.data.rateOverrides[0].usdMicrosPerMillionTokens, "123");
      assert.ok(r.env.data.approvalCommand.includes(`--rule ${RULE_IMPORTED}`));
      assert.ok(r.env.data.approvalDryRunCommand.includes("--dry-run"));
      assert.ok(r.env.data.approvalCommand.includes("<sidecar>"));
      assert.equal(r.body.includes(root), false);
    } finally {
      await started.close();
      readPort.close();
    }
  });
});

