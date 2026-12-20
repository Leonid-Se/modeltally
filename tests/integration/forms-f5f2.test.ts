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
      // Non-client launches are explicitly uncovered (covered is a
      // derived boolean in v1; null remains reserved in the DTO).
      assert.ok(launches.some((l: any) => l.runId === "run-2" && l.covered === false));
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
      assert.equal(items.length, 3);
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

describe("F5/F2 acceptance fixes (round 3)", () => {
  test("privacy demotionReasons come from the core reason; most_numerous is unknown source; no_snapshot is visible", async () => {
    const root = tmpRoot();
    const sidecarPath = join(root, "sidecar.db");
    seedMain(sidecarPath);
    const plain = await startForms(sidecarPath);
    try {
      const card = await getJson(plain.started.origin, "/api/v1/models/opencode-go/model-a");
      assert.deepEqual(card.env.data.privacy.data.demotionReasons,
        ["untagged_requires_explicit_default"]);

      const beforeAll = await getJson(plain.started.origin,
        `/api/v1/models/opencode-go/model-a?asOf=${new Date(T0 - DAY).toISOString()}`);
      assert.equal(beforeAll.env.data.privacy.data.group, "UNK");
      assert.equal(beforeAll.env.data.privacy.data.classificationReason, "no_snapshot");
    } finally {
      await plain.started.close();
      plain.readPort.close();
    }

    const defaultLayer = await startForms(sidecarPath, {
      privacy: { default: "shadow" },
    });
    try {
      const cardDefault = await getJson(defaultLayer.started.origin,
        "/api/v1/models/opencode-go/model-a");
      // An owner default layer is still an owner declaration.
      assert.equal(cardDefault.env.data.privacy.data.policySource, "owner");
      assert.equal(cardDefault.env.data.privacy.data.appliedLevel, "shadow");
    } finally {
      await defaultLayer.started.close();
      defaultLayer.readPort.close();
    }

    const layered = await startForms(sidecarPath, {
      privacy: { groups: { "ZDR+": "deny" } },
    });
    try {
      const cardC = await getJson(layered.started.origin, "/api/v1/models/opencode-go/model-c");
      assert.equal(cardC.status, 200);
      // ZDR- has no explicit layer; the most-numerous inference from
      // the explicit ZDR+ deny tightens it, but that is not an owner
      // declaration for this model: policySource stays unknown.
      assert.equal(cardC.env.data.privacy.data.policySource, "unknown");
      assert.equal(cardC.env.data.privacy.data.appliedLevel, "deny");
    } finally {
      await layered.started.close();
      layered.readPort.close();
    }
  });

  test("identity unattributed rows carry real counts, never fabricated zeros", async () => {
    const root = tmpRoot();
    const sidecarPath = join(root, "sidecar.db");
    seedMain(sidecarPath);
    const opened = openSidecar(sidecarPath, { create: true });
    try {
      opened.database.transaction((tx) => {
        opened.store.recordOutcome(tx, {
          id: "out-unattr" as never, recordedAtMs: NOW - 1000,
          providerId: "opencode-go", modelId: "model-a", verdict: "failure",
          source: "automatic", signal: "auto_steps",
        });
        opened.store.insertLaunch(tx, {
          id: "launch-unattr", runId: "run-unattr", anchor: "setup",
          source: "observer", launchedAtMs: NOW - 2000,
        });
      });
    } finally {
      opened.database.close();
    }
    const { started, readPort } = await startForms(sidecarPath);
    try {
      const r = await getJson(started.origin, "/api/v1/status?section=identity");
      const devices = r.env.data.result.data.devices;
      const unattributed = devices.find((d: any) => d.origin === "unknown");
      assert.ok(unattributed !== undefined, "unattributed device row must exist");
      assert.equal("deviceId" in unattributed, false);
      assert.equal(unattributed.outcomes, "1");
      assert.equal(unattributed.launches, "1");
      // Unattributed aggregate always sorts last (never as "").
      assert.equal(devices[devices.length - 1]?.deviceId, undefined);
      assert.equal(devices[devices.length - 1]?.origin, "unknown");
    } finally {
      await started.close();
      readPort.close();
    }
  });

  test("status lists over their bound are partial, never complete-known", async () => {
    const root = tmpRoot();
    const sidecarPath = join(root, "sidecar.db");
    const opened = openSidecar(sidecarPath, { create: true });
    try {
      opened.database.transaction((tx) => {
        opened.store.setDeviceId(tx, DEVICE);
        for (let i = 0; i < 55; i++) {
          opened.store.saveResidualObservation(tx, {
            id: `resobs-${String(i).padStart(4, "0")}` as never,
            accountScope: "opencode-go", kind: "observed",
            observedAtMs: T0 + i * 1000,
            payloadJson: JSON.stringify({
              windows: [{ key: "monthly", percent: 1, status: "ok" }],
            }),
          });
        }
      });
    } finally {
      opened.database.close();
    }
    const { started, readPort } = await startForms(sidecarPath);
    try {
      const r = await getJson(started.origin, "/api/v1/status?section=observations");
      assert.equal(r.status, 200);
      assert.equal(r.env.data.result.completeness, "partial");
      assert.ok(r.env.data.result.unknown.some((u: any) =>
        u.code === "observations" && u.reason === "insufficient_evidence"));
      assert.equal(r.env.data.result.data.residualObservations.length, 50);
    } finally {
      await started.close();
      readPort.close();
    }
  });

  test("corrupt residual percent does not fail status sections with a 500", async () => {
    const root = tmpRoot();
    const sidecarPath = join(root, "sidecar.db");
    const opened = openSidecar(sidecarPath, { create: true });
    try {
      opened.database.transaction((tx) => {
        opened.store.setDeviceId(tx, DEVICE);
        tx.execute(
          "INSERT INTO residual_observation(id, account_scope, kind, observed_at, payload_json) VALUES ('res-garbage-1', 'opencode-go', 'observed', ?, '{}')",
          [T0],
        );
        tx.execute(
          "INSERT INTO residual_window(observation_id, window_key, percent_scaled, resets_at, status) VALUES ('res-garbage-1', 'monthly', 'garbage', NULL, 'ok')",
          [],
        );
      });
    } finally {
      opened.database.close();
    }
    const { started, readPort } = await startForms(sidecarPath);
    try {
      const r = await getJson(started.origin, "/api/v1/status");
      assert.equal(r.status, 200);
      const observations = r.env.data.observations;
      assert.ok(observations.data !== undefined);
      // The corrupt percent is disclosed, not silently dropped (nit 1).
      assert.equal(observations.completeness, "partial");
      assert.ok(observations.unknown.some((u: any) =>
        u.code === "observations" && u.reason === "invalid_data"));
      const wins = observations.data.residualObservations[0].windows;
      assert.equal(wins.length, 1);
      assert.equal("usedPercent" in wins[0], false);
      assert.equal(r.env.data.counts.completeness, "known");
    } finally {
      await started.close();
      readPort.close();
    }
  });

  test("outer coverage and provenance.devices on status summary and model card (G13)", async () => {
    const root = tmpRoot();
    const sidecarPath = join(root, "sidecar.db");
    seedMain(sidecarPath);
    const { started, readPort } = await startForms(sidecarPath);
    try {
      const summary = await getJson(started.origin, "/api/v1/status");
      assert.ok(summary.env.coverage.devicesIncluded.includes(DEVICE));
      assert.ok(summary.env.provenance.devices.some((d: any) =>
        d.deviceId === DEVICE && d.origin === "local"));
      const counts = await getJson(started.origin, "/api/v1/status?section=counts");
      assert.ok(counts.env.data.result.coverage.devicesIncluded.includes(DEVICE));

      const card = await getJson(started.origin, "/api/v1/models/opencode-go/model-a");
      assert.ok(card.env.coverage.devicesIncluded.includes(DEVICE));
      assert.ok(card.env.coverage.devicesIncluded.includes(DEVICE2));
      assert.ok(card.env.provenance.devices.length >= 2);
    } finally {
      await started.close();
      readPort.close();
    }
  });
});

