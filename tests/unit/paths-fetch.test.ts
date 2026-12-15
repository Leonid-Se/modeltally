import assert from "node:assert/strict";
import { describe, test } from "node:test";

import { resolvePaths } from "../../src/adapters/fs/path.js";
import { fetchGoUsage } from "../../src/adapters/usage/go-usage.js";
import { fetchCatalogSnapshot } from "../../src/adapters/catalog/fetch.js";
import { sanitizeRecordedUrl } from "../../src/core/catalog.js";

describe("Go usage fetch", () => {
  test("rejects non-HTTPS and non-loopback URLs without calling fetch", async () => {
    let called = false;
    const fetchFn = async () => {
      called = true;
      return { ok: true, status: 200, text: async () => "{}" };
    };
    await assert.rejects(
      fetchGoUsage({ apiKey: "test-key", url: "http://example.com/usage?api_key=SECRET", capturedAtMs: 1000, fetchFn }),
      (err: unknown) => {
        assert.ok(err instanceof Error);
        assert.match(err.message, /must use https/);
        assert.equal(err.message.includes("SECRET"), false);
        return true;
      },
    );
    await assert.rejects(
      fetchGoUsage({ apiKey: "test-key", url: "ftp://127.0.0.1/usage", capturedAtMs: 1000, fetchFn }),
      /must use https/,
    );
    assert.equal(called, false);
  });

  test("allows HTTPS and loopback HTTP URLs", async () => {
    const payload = JSON.stringify({
      usage: { rolling: { percent: 10 }, weekly: { percent: 20 }, monthly: { percent: 30 } },
    });
    const fetchFn = async () => ({ ok: true, status: 200, text: async () => payload });
    const https = await fetchGoUsage({
      apiKey: "test-key", url: "https://example.com/usage", capturedAtMs: 1000, fetchFn,
    });
    assert.equal(https.windows.length, 3);
    const loopback = await fetchGoUsage({
      apiKey: "test-key", url: "http://127.0.0.1:4096/usage", capturedAtMs: 1000, fetchFn,
    });
    assert.equal(loopback.windows.length, 3);
    const ipv6 = await fetchGoUsage({
      apiKey: "test-key", url: "http://[::1]:8000/usage", capturedAtMs: 1000, fetchFn,
    });
    assert.equal(ipv6.windows.length, 3);
  });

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

describe("default sidecar path (standard user data dir)", () => {
  const norm = (p: string) => p.replace(/\\/g, "/");
  const base = { exists: () => false, homeDir: "C:/home", cwd: "C:/work" };

  test("defaults to ~/.local/share/modeltally/modeltally.db, not cwd/.data", () => {
    const resolved = resolvePaths({ ...base, env: {} });
    assert.equal(norm(resolved.sidecarDbPath), "C:/home/.local/share/modeltally/modeltally.db");
  });

  test("XDG_DATA_HOME prefixes the standard layout", () => {
    const resolved = resolvePaths({ ...base, env: { XDG_DATA_HOME: "E:/xdg" } });
    assert.equal(norm(resolved.sidecarDbPath), "E:/xdg/modeltally/modeltally.db");
  });

  test("MODELTALLY_DATA_DIR overrides the directory; legacy spelling still read", () => {
    assert.equal(
      norm(resolvePaths({ ...base, env: { MODELTALLY_DATA_DIR: "D:/data" } }).sidecarDbPath),
      "D:/data/modeltally.db",
    );
    assert.equal(
      norm(resolvePaths({ ...base, env: { MODELTTALLY_DATA_DIR: "D:/legacy" } }).sidecarDbPath),
      "D:/legacy/modeltally.db",
    );
  });

  test("MODELTALLY_DB beats legacy MODELTTALLY_DB and the default", () => {
    assert.equal(
      resolvePaths({ ...base, env: { MODELTALLY_DB: "C:/canon.db", MODELTTALLY_DB: "C:/legacy.db" } }).sidecarDbPath,
      "C:/canon.db",
    );
    assert.equal(
      resolvePaths({ ...base, env: { MODELTTALLY_DB: "C:/legacy.db" } }).sidecarDbPath,
      "C:/legacy.db",
    );
  });

  test("empty explicit sidecar falls back to env then default", () => {
    assert.equal(resolvePaths({ ...base, explicitSidecarPath: "", env: { MODELTALLY_DB: "C:/canon.db" } }).sidecarDbPath, "C:/canon.db");
    assert.equal(resolvePaths({ ...base, explicitSidecarPath: "", env: { MODELTTALLY_DB: "C:/legacy.db" } }).sidecarDbPath, "C:/legacy.db");
    assert.match(norm(resolvePaths({ ...base, explicitSidecarPath: "", env: {} }).sidecarDbPath), /modeltally\/modeltally.db$/);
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
