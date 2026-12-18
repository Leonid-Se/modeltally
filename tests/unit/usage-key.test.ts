import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, test } from "node:test";

import { resolveGoUsageApiKey } from "../../src/adapters/usage/key.js";
import { DEFAULT_GO_USAGE_URL } from "../../src/adapters/usage/go-usage.js";
import { cacheIdentityEquals } from "../../src/core/quota-gate.js";

function dbWithCredential(label: string, token: string): string {
  const dir = mkdtempSync(join(tmpdir(), "modeltally-key-"));
  const path = join(dir, "opencode.db");
  const db = new DatabaseSync(path);
  db.exec(
    "CREATE TABLE credential (id TEXT PRIMARY KEY, integration_id TEXT, label TEXT NOT NULL, value TEXT NOT NULL, active INTEGER)",
  );
  db.prepare(
    "INSERT INTO credential(id, integration_id, label, value, active) VALUES ('c1', 'opencode', ?, ?, 1)",
  ).run(label, JSON.stringify({ access: token }));
  db.close();
  return path;
}

describe("resolveGoUsageApiKey", () => {
  test("env key wins and identity names the env source (no label, no secret)", () => {
    const db = dbWithCredential("Personal", "store-token");
    const r = resolveGoUsageApiKey({
      env: { MODELTALLY_GO_API_KEY: "env-token" },
      sourceDbPath: db,
    });
    assert.equal(r.apiKey, "env-token");
    assert.equal(r.identity.keySource, "env:MODELTALLY_GO_API_KEY");
    assert.equal(r.identity.credentialLabel, undefined);
    assert.equal(r.identity.endpointUrl, DEFAULT_GO_USAGE_URL);
  });

  test("double-T configured env name is normalised to the canonical name", () => {
    const r = resolveGoUsageApiKey({
      config: { apiKeyEnv: "MODELTTALLY_GO_API_KEY" },
      env: { MODELTALLY_GO_API_KEY: "env-token", MODELTTALLY_GO_API_KEY: "wrong-token" },
    });
    assert.equal(r.apiKey, "env-token");
    assert.equal(r.identity.keySource, "env:MODELTALLY_GO_API_KEY");
  });

  test("credential store is used for the default endpoint with label identity", () => {
    const db = dbWithCredential("Personal", "store-token");
    const r = resolveGoUsageApiKey({ env: {}, sourceDbPath: db });
    assert.equal(r.apiKey, "store-token");
    assert.equal(r.identity.keySource, "credential-store");
    assert.equal(r.identity.credentialLabel, "Personal");
    assert.equal(r.identity.sourceDbPath, db);
  });

  test("store token never goes to a custom endpoint", () => {
    const db = dbWithCredential("Personal", "store-token");
    const r = resolveGoUsageApiKey({
      config: { goUrl: "https://example.com/usage" },
      env: {},
      sourceDbPath: db,
    });
    assert.equal(r.apiKey, undefined);
    assert.equal(r.identity.keySource, "none");
  });

  test("custom endpoint identity is sanitised (no userinfo or query)", () => {
    const r = resolveGoUsageApiKey({
      config: {
        goUrl: "https://user:secret@example.com/usage?api_key=SECRET",
        apiKeyEnv: "MODELTALLY_GO_API_KEY",
      },
      env: { MODELTALLY_GO_API_KEY: "env-token" },
    });
    assert.equal(r.apiKey, "env-token");
    assert.equal(r.identity.endpointUrl, "https://example.com/usage");
    assert.equal(JSON.stringify(r.identity).includes("SECRET"), false);
  });

  test("custom endpoint only gets a key from an explicitly paired env name", () => {
    const goUrl = "https://example.com/usage";
    // The default env is not implicitly paired with a custom origin.
    const unpaired = resolveGoUsageApiKey({
      config: { goUrl },
      env: { MODELTALLY_GO_API_KEY: "env-token" },
    });
    assert.equal(unpaired.apiKey, undefined);
    assert.equal(unpaired.identity.keySource, "none");
    // Explicit pairing with the same name is allowed.
    const paired = resolveGoUsageApiKey({
      config: { goUrl, apiKeyEnv: "MODELTALLY_GO_API_KEY" },
      env: { MODELTALLY_GO_API_KEY: "env-token" },
    });
    assert.equal(paired.apiKey, "env-token");
    // A dedicated name wins over the default one.
    const custom = resolveGoUsageApiKey({
      config: { goUrl, apiKeyEnv: "MY_CUSTOM_KEY" },
      env: { MY_CUSTOM_KEY: "custom-token", MODELTALLY_GO_API_KEY: "default-token" },
    });
    assert.equal(custom.apiKey, "custom-token");
    assert.equal(custom.identity.keySource, "env:MY_CUSTOM_KEY");
  });

  test("cache identity distinguishes custom URLs differing only in query", () => {
    const resolve = (tenant: string) => resolveGoUsageApiKey({
      config: { goUrl: `https://example.com/usage?tenant=${tenant}`, apiKeyEnv: "K" },
      env: { K: "token" },
    });
    const a = resolve("a");
    const b = resolve("b");
    // The stored URL stays sanitised; the fingerprint separates them.
    assert.equal(a.identity.endpointUrl, b.identity.endpointUrl);
    assert.equal(a.identity.endpointUrl, "https://example.com/usage");
    assert.notEqual(a.identity.endpointFingerprint, b.identity.endpointFingerprint);
    assert.equal(cacheIdentityEquals(a.identity, b.identity), false);
    assert.equal(cacheIdentityEquals(a.identity, resolve("a").identity), true);
    assert.equal(JSON.stringify(a.identity).includes("tenant=a"), false);
  });

  test("empty env value falls through to the store; no key anywhere yields none", () => {
    const db = dbWithCredential("Personal", "store-token");
    const r = resolveGoUsageApiKey({
      env: { MODELTALLY_GO_API_KEY: "" },
      sourceDbPath: db,
    });
    assert.equal(r.apiKey, "store-token");
    const none = resolveGoUsageApiKey({ env: {} });
    assert.equal(none.apiKey, undefined);
    assert.equal(none.identity.keySource, "none");
  });
});
