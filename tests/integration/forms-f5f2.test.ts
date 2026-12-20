/* eslint-disable @typescript-eslint/no-explicit-any -- JSON envelope navigation in tests */
import assert from "node:assert/strict";
import { join } from "node:path";
import { describe, test } from "node:test";
import { openSidecar } from "../../src/adapters/sidecar/sidecar.js";
import { knownSection, validateViewEnvelope } from "../../packages/forms/src/envelope.js";
import { T0, DAY, NOW, DEVICE, DEVICE2, ARCHIVED_ID, PV1, PV2, tmpRoot, seedMain, startForms, getJson, assertNoSecrets } from "../helpers/formsSeed.js";

describe("F5 data status", () => {
  test("summary has all ten sections; section request returns only it; catalog detail", async () => {
    const root = tmpRoot();
    const sidecarPath = join(root, "sidecar.db");
    seedMain(sidecarPath);
    const { started, readPort } = await startForms(sidecarPath, {
      identityRaw: {
        version: 1,
        installationLabels: { [DEVICE]: "laptop" },
        subscriptions: [{
          provider: "opencode-go", tier: "go", planVersionId: PV1,
          label: "main-sub", ownerLabel: "owner-one",
        }],
      },
      retention: { payloadMaxBytes: 4096, payloadTtlDays: 7 },
    });
    try {
      const summary = await getJson(started.origin, "/api/v1/status");
      assert.equal(summary.status, 200);
      assertNoSecrets(summary.body);
      const names = Object.keys(summary.env.data).sort();
      assert.deepEqual(names, [
        "catalog", "counts", "generations", "identity", "ingest",
        "launches", "observations", "retention", "sidecar", "source",
      ]);
      const identity = summary.env.data.identity.data;
      assert.equal(identity.installationInitialized, true);
      assert.equal(identity.installation.deviceId, DEVICE);
      assert.equal(identity.installation.localLabel, "laptop");
      assert.equal(identity.subscriptions[0].localLabel, "main-sub");
      assert.deepEqual(summary.env.data.counts.data.populations.map((p: any) => p.code),
        ["revisions", "full_facts", "partial_facts", "unpriced_revisions", "pricing_attempts"]);
      assert.ok(summary.env.data.generations.data.priceGenerations
        .some((g: any) => g.stamp.startsWith("pricegen-")));
      assert.ok(summary.env.data.generations.data.normGenerations
        .some((g: any) => g.stamp === "normgen-test1"));

      const one = await getJson(started.origin, "/api/v1/status?section=counts");
      assert.equal(one.env.data.section, "counts");
      assert.deepEqual(Object.keys(one.env.data).sort(), ["result", "section"]);

      const detail = await getJson(started.origin,
        `/api/v1/status?section=catalog&id=${ARCHIVED_ID}`);
      assert.equal(detail.status, 200);
      assert.equal(detail.env.data.result.data.snapshot.trustState, "archived");
      assert.ok(detail.env.data.result.notices.some((n: any) => n.code === "snapshot_archived"));
      const missing = await getJson(started.origin,
        "/api/v1/status?section=catalog&id=nope000000000000000000001");
      assert.equal(missing.status, 404);
      assert.equal(missing.env.error.code, "not_found");

      const badCombo = await getJson(started.origin, "/api/v1/status?section=counts&id=abc");
      assert.equal(badCombo.status, 400);
      assert.equal(badCombo.env.error.params.field, "id");

      const obs = summary.env.data.observations.data;
      assert.equal(obs.catalogObservations[0].payloadState, "evicted");
      assert.equal(obs.interpretations[0].pricesStatus, "partial");
      assert.equal(obs.residualObservations.length, 1);
      const launches = summary.env.data.launches.data.launches;
      assert.equal(launches[0].covered, true);
      assert.equal(summary.env.data.sidecar.data.integrityCheck, "not_checked");
      assert.equal(summary.env.data.retention.data.payloadMaxBytes, "4096");
      assert.equal(summary.env.data.retention.data.payloadTtlMs, String(7 * 86_400_000));
    } finally {
      await started.close();
      readPort.close();
    }
  });

  test("identity: invalid section ignored whole with safe count; duplicates dropped together", async () => {
    const root = tmpRoot();
    const sidecarPath = join(root, "sidecar.db");
    seedMain(sidecarPath);
    const bad = await startForms(sidecarPath, {
      identityRaw: { version: 2, installationLabels: { [DEVICE]: "laptop" } },
    });
    try {
      const r = await getJson(bad.started.origin, "/api/v1/status?section=identity");
      assert.equal(r.env.data.result.data.installation.localLabel, undefined);
      assert.ok(r.env.data.result.notices.some((n: any) =>
        n.code === "identity_config_invalid" && n.params.count === "1"));
      assert.equal(r.body.includes("laptop"), false);
    } finally {
      await bad.started.close();
      bad.readPort.close();
    }
    const dup = await startForms(sidecarPath, {
      identityRaw: {
        version: 1,
        subscriptions: [
          { provider: "opencode-go", tier: "go", planVersionId: PV1, label: "one" },
          { provider: "opencode-go", tier: "go", planVersionId: PV1, label: "two" },
          { provider: "opencode-go", tier: "go", planVersionId: PV2, label: "kept",
            effectiveFromMs: 123 },
          { provider: "opencode-go", tier: "go", planVersionId: "missing-pv-00000000001", label: "ghost" },
        ],
      },
    });
    try {
      const r = await getJson(dup.started.origin, "/api/v1/status?section=identity");
      // duplicate pair dropped together; interval-field entry and unknown
      // planVersionId entry dropped individually: nothing kept.
      assert.equal(r.env.data.result.data.subscriptions.length, 0);
      assert.ok(r.env.data.result.notices.some((n: any) => n.code === "identity_config_invalid"));
      assert.equal(r.body.includes("kept"), false);
      assert.equal(r.body.includes("ghost"), false);
    } finally {
      await dup.started.close();
      dup.readPort.close();
    }
  });

  test("unsupported layout diagnostic: shell+status with safe error, no path", async () => {
    const root = tmpRoot();
    const sidecarPath = join(root, "sidecar.db");
    seedMain(sidecarPath);
    const opened = openSidecar(sidecarPath, { create: true });
    opened.database.transaction((tx) => {
      tx.execute("UPDATE meta SET value = 'NOT_CURRENT' WHERE key = 'layout'");
    });
    opened.database.close();
    const { started, readPort } = await startForms(sidecarPath);
    try {
      const r = await getJson(started.origin, "/api/v1/status?section=counts");
      // Single failing section: outer envelope is unknown without data,
      // with the diagnostic cause surfaced once at the outer level.
      assert.equal(r.env.completeness, "unknown");
      assert.equal(r.env.error.code, "unsupported_layout");
      assert.equal(r.env.data, undefined);
      assert.equal(r.body.includes(root), false);
      assertNoSecrets(r.body);
    } finally {
      await started.close();
      readPort.close();
    }
  });
});

describe("F2 model list and card", () => {
  test("list current catalog; card terms/privacy/host/recommendation", async () => {
    const root = tmpRoot();
    const sidecarPath = join(root, "sidecar.db");
    seedMain(sidecarPath);
    const { started, readPort } = await startForms(sidecarPath);
    try {
      const list = await getJson(started.origin, "/api/v1/models");
      assert.equal(list.status, 200);
      assertNoSecrets(list.body);
      const items = list.env.data.items.data;
      assert.equal(items.length, 2);
      const byModel = new Map<string, any>(items.map((i: any) => [i.model, i]));
      assert.equal(byModel.get("model-a").era, "paid");
      assert.equal(byModel.get("model-b").era, "free");
      assert.equal(byModel.get("model-a").hostAllowed, "unreported");

      const card = await getJson(started.origin, "/api/v1/models/opencode-go/model-a");
      assert.equal(card.status, 200);
      assertNoSecrets(card.body);
      assert.equal(card.env.data.hostAllowed.data.status, "unreported");
      const terms = card.env.data.terms.data;
      assert.equal(terms.era, "paid");
      assert.equal(terms.rates.length, 2);
      assert.deepEqual(terms.rates[0].rate, {
        unit: "list_USD_micros_per_million", perUnit: "tokens", value: "1000000",
      });
      assert.equal(terms.rates[0].tierMinContextTokens, "0");
      const privacy = card.env.data.privacy.data;
      assert.equal(privacy.group, "ZDR+");
      assert.equal(privacy.appliedLevel, "advise");
      const rec = card.env.data.recommendation.data;
      assert.ok(["advise", "shadow"].includes(rec.status));
      assert.equal(rec.manual, "2");
      assert.equal(rec.untaggedFailures, "1");
      const perDevice = card.env.data.perDeviceOutcomes.data;
      assert.equal(perDevice.length, 2);
      assert.ok(perDevice.some((d: any) => d.origin === "local" && d.successes === "2"));
      assert.ok(perDevice.some((d: any) => d.origin === "imported" && d.sourceDeviceId === DEVICE2));

      // alias ambiguity: shared-alias is claimed by both models
      const aliases = card.env.data.identity.data.aliases;
      assert.ok(aliases.some((a: any) => a.alias === "shared-alias" && a.ambiguous === true));
    } finally {
      await started.close();
      readPort.close();
    }
  });

  test("card: x0 multiplier, missing privacy attrs -> UNK, asOf snapshot selection, selectors", async () => {
    const root = tmpRoot();
    const sidecarPath = join(root, "sidecar.db");
    seedMain(sidecarPath);
    const { started, readPort } = await startForms(sidecarPath);
    try {
      const cardB = await getJson(started.origin, "/api/v1/models/opencode-go/model-b");
      assert.equal(cardB.status, 200);
      const termsB = cardB.env.data.terms.data;
      assert.equal(termsB.era, "free");
      assert.equal(termsB.multipliers[0].factorScaled, "0");
      assert.equal(termsB.multipliers[0].ruleKind, "time");
      const privacyB = cardB.env.data.privacy.data;
      assert.equal(privacyB.group, "UNK");
      assert.deepEqual(privacyB.missingAttributes.sort(), ["training", "zdr"]);
      assert.equal(privacyB.appliedLevel, "deny");

      const before = await getJson(started.origin,
        `/api/v1/models/opencode-go/model-a?asOf=${new Date(T0 - DAY).toISOString()}`);
      assert.equal(before.env.data.terms.completeness, "unknown");
      assert.equal(before.env.data.terms.data, undefined);

      const deviceFiltered = await getJson(started.origin,
        `/api/v1/models/opencode-go/model-a?device=${DEVICE2}`);
      assert.equal(deviceFiltered.env.data.recommendation.data.total, "1");
      assert.equal(deviceFiltered.env.data.perDeviceOutcomes.data.length, 1);

      const missing = await getJson(started.origin, "/api/v1/models/opencode-go/no-such-model");
      assert.equal(missing.status, 404);
      assert.equal(missing.env.error.code, "not_found");

      const bad = await getJson(started.origin, "/api/v1/models/opencode-go/model-a?bogus=1");
      assert.equal(bad.status, 400);
      assert.equal(bad.env.error.code, "invalid_selector");
      assert.equal(bad.body.includes("bogus"), false);
    } finally {
      await started.close();
      readPort.close();
    }
  });

  test("reserved ZDR<n> group survives envelope validation", () => {
    const env = knownSection({
      group: "ZDR<n>", missingAttributes: [], appliedLevel: "shadow",
      policySource: "builtin", demotionReasons: [],
      provenance: { sourceKinds: ["sidecar"] },
    }, {
      asOfMs: NOW, generatedAtMs: NOW, provenance: { sourceKinds: ["sidecar"] },
    });
    assert.equal(validateViewEnvelope(env), true);
  });
});

