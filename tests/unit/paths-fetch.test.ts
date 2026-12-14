import assert from "node:assert/strict";
import { describe, test } from "node:test";

import { resolvePaths } from "../../src/adapters/fs/path.js";
import { fetchGoUsage } from "../../src/adapters/usage/go-usage.js";
import { fetchCatalogSnapshot } from "../../src/adapters/catalog/fetch.js";
import { sanitizeRecordedUrl } from "../../src/core/catalog.js";

describe("Go usage fetch", () => {
  test("sends User-Agent and surfaces 429 distinctly", async () => {
    let seenHeaders: Record<string, string> | undefined;
    await assert.rejects(
      fetchGoUsage({
        apiKey: "test-key",
        capturedAtMs: 1000,
        fetchFn: async (_url, init) => {
          seenHeaders = init?.headers;
          return { ok: false, status: 429, text: async () => "" };
        },
      }),
      /429/,
    );
    assert.equal(seenHeaders?.["user-agent"], "modeltally/0.0.1");
    assert.equal(seenHeaders?.authorization, "Bearer test-key");
  });
});

describe("explicit --db is authoritative", () => {
  test("missing explicit path does not fall back to a discovered DB", () => {
    const resolved = resolvePaths({
      explicitDbPath: "C:/nope/opencode.db",
      opencodeCliDbPath: "C:/discovered/opencode.db",
      env: {},
      homeDir: "C:/home",
      cwd: "C:/work",
      exists: (p) => p !== "C:/nope/opencode.db",
    });
    assert.equal(resolved.sourceDbPath, undefined);
    assert.deepEqual(resolved.sourceDbCandidates, ["C:/nope/opencode.db"]);
  });

  test("existing explicit path wins over CLI discovery", () => {
    const resolved = resolvePaths({
      explicitDbPath: "C:/chosen/opencode.db",
      opencodeCliDbPath: "C:/discovered/opencode.db",
      env: {},
      homeDir: "C:/home",
      cwd: "C:/work",
      exists: () => true,
    });
    assert.equal(resolved.sourceDbPath, "C:/chosen/opencode.db");
  });
});

describe("catalog URL sanitization", () => {
  test("sanitizeRecordedUrl strips query, fragment and userinfo", () => {
    assert.equal(
      sanitizeRecordedUrl("https://user:secret@example.com/v1/models?api_key=SECRET#frag"),
      "https://example.com/v1/models",
    );
    assert.equal(sanitizeRecordedUrl("not a url?api_key=SECRET"), "not a url");
  });

  test("fetch errors and stored snapshot URLs never carry the secret", async () => {
    const secretUrl = "https://example.com/v1/models?api_key=TOPSECRET";
    await assert.rejects(
      fetchCatalogSnapshot({
        sourceKind: "go",
        url: secretUrl,
        fetchedAtMs: 1000,
        randomBytes: (n) => new Uint8Array(n),
        fetchFn: async () => ({ ok: false, status: 500, text: async () => "boom" }),
      }),
      (err: unknown) => {
        assert.ok(err instanceof Error);
        assert.equal(err.message.includes("TOPSECRET"), false);
        return true;
      },
    );
    const snap = await fetchCatalogSnapshot({
      sourceKind: "go",
      url: secretUrl,
      fetchedAtMs: 1000,
      randomBytes: (n) => new Uint8Array(n),
      fetchFn: async () => ({
        ok: true,
        status: 200,
        text: async () => JSON.stringify({ data: [{ id: "m1", cost: { text: { input: { price: 1 }, output: { price: 2 } } } }] }),
      }),
    });
    assert.equal(snap.sourceUrl.includes("TOPSECRET"), false);
    assert.equal(snap.sourceUrl, "https://example.com/v1/models");
  });
});
