import assert from "node:assert/strict";
import { describe, test } from "node:test";

import { resolvePaths, resolveStateDir } from "../../src/adapters/fs/path.js";
import { fetchGoUsage, GoUsageError } from "../../src/adapters/usage/go-usage.js";
import { CATALOG_MAX_BYTES, fetchCatalogSnapshot } from "../../src/adapters/catalog/fetch.js";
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

  test("errors carry structured kinds; messages unchanged", async () => {
    const kindOf = async (p: Promise<unknown>): Promise<string> => {
      try {
        await p;
      } catch (err) {
        assert.ok(err instanceof GoUsageError);
        return err.kind;
      }
      throw new Error("expected rejection");
    };
    assert.equal(
      await kindOf(fetchGoUsage({
        apiKey: "k", capturedAtMs: 1,
        fetchFn: async () => ({ ok: false, status: 401, text: async () => "" }),
      })),
      "unauthorized",
    );
    assert.equal(
      await kindOf(fetchGoUsage({
        apiKey: "k", capturedAtMs: 1,
        fetchFn: async () => ({ ok: false, status: 429, text: async () => "" }),
      })),
      "rate_limited",
    );
    assert.equal(
      await kindOf(fetchGoUsage({
        apiKey: "k", capturedAtMs: 1,
        fetchFn: async () => ({ ok: false, status: 503, text: async () => "" }),
      })),
      "http_503",
    );
    assert.equal(
      await kindOf(fetchGoUsage({ apiKey: "", capturedAtMs: 1 })),
      "invalid_key",
    );
    assert.equal(
      await kindOf(fetchGoUsage({
        apiKey: "k", url: "http://example.com/usage", capturedAtMs: 1,
        fetchFn: async () => ({ ok: true, status: 200, text: async () => "{}" }),
      })),
      "invalid_url",
    );
  });

  test("signal is passed through to the fetch function", async () => {
    let seenSignal: AbortSignal | undefined;
    const controller = new AbortController();
    await fetchGoUsage({
      apiKey: "k",
      capturedAtMs: 1,
      signal: controller.signal,
      fetchFn: async (_url, init) => {
        seenSignal = init?.signal;
        return {
          ok: true, status: 200,
          text: async () => JSON.stringify({ usage: { rolling: { percent: 1 }, weekly: { percent: 2 } } }),
        };
      },
    });
    assert.equal(seenSignal, controller.signal);
  });

  test("network failure is wrapped as a network-kind GoUsageError", async () => {
    await assert.rejects(
      fetchGoUsage({
        apiKey: "k", capturedAtMs: 1,
        fetchFn: async () => { throw new TypeError("fetch failed"); },
      }),
      (err: unknown) => {
        assert.ok(err instanceof GoUsageError);
        assert.equal(err.kind, "network");
        return true;
      },
    );
  });

  test("fetch and body aborts are timeouts; stream and JSON failures differ", async () => {
    const options = { apiKey: "k", capturedAtMs: 1 };
    const body = (text: () => Promise<string>) => async () => ({ ok: true, status: 200, text });
    const abort = async () => { throw new DOMException("abort", "AbortError"); };
    await assert.rejects(fetchGoUsage({ ...options, fetchFn: abort }), { kind: "timeout" });
    await assert.rejects(fetchGoUsage({ ...options, fetchFn: body(abort) }), { kind: "timeout" });
    await assert.rejects(fetchGoUsage({
      ...options, fetchFn: body(async () => { throw new TypeError("stream error"); }),
    }), { kind: "network" });
    await assert.rejects(fetchGoUsage({
      ...options, fetchFn: body(async () => "<html>"),
    }), { kind: "invalid_payload" });
  });

  test("extra payload windows are preserved; invalid extras dropped", async () => {
    const snap = await fetchGoUsage({
      apiKey: "k",
      capturedAtMs: 1000,
      fetchFn: async () => ({
        ok: true, status: 200,
        text: async () => JSON.stringify({
          usage: {
            rolling: { percent: 10 },
            weekly: { percent: 20 },
            yearly: { percent: 70, status: "ok" },
            bogus: { nope: true },
          },
        }),
      }),
    });
    assert.deepEqual(snap.windows.map((w) => w.key), ["rolling", "weekly", "yearly"]);
  });

  test("an absent required window is partial data; malformed or empty stays an error", async () => {
    const call = (usage: unknown) => fetchGoUsage({
      apiKey: "k",
      capturedAtMs: 1000,
      fetchFn: async () => ({
        ok: true, status: 200, text: async () => JSON.stringify({ usage }),
      }),
    });
    // weekly absent: keep rolling so the gate can mark the other blind.
    const partial = await call({ rolling: { percent: 10 } });
    assert.deepEqual(partial.windows.map((w) => [w.key, w.percent]), [["rolling", 10]]);
    // A present but malformed window is not "absent".
    await assert.rejects(call({ rolling: { percent: 10 }, weekly: { percent: 200 } }),
      { kind: "invalid_payload" });
    await assert.rejects(call({ rolling: { percent: 10 }, weekly: null }),
      { kind: "invalid_payload" });
    // The optional monthly window may be explicitly null.
    const noMonthly = await call({ rolling: { percent: 10 }, weekly: { percent: 20 }, monthly: null });
    assert.deepEqual(noMonthly.windows.map((w) => w.key), ["rolling", "weekly"]);
    await assert.rejects(call({}), { kind: "invalid_payload" });
  });
});

describe("state dir resolution", () => {
  const base = { homeDir: "C:/home" };

  test("defaults to ~/.local/state/modeltally", () => {
    assert.equal(
      resolveStateDir({ ...base, env: {} }).replace(/\\/g, "/"),
      "C:/home/.local/state/modeltally",
    );
  });

  test("XDG_STATE_HOME and MODELTALLY_STATE_DIR override; empty falls back", () => {
    assert.equal(
      resolveStateDir({ ...base, env: { XDG_STATE_HOME: "E:/state" } }).replace(/\\/g, "/"),
      "E:/state/modeltally",
    );
    assert.equal(
      resolveStateDir({ ...base, env: { XDG_STATE_HOME: "E:/state", MODELTALLY_STATE_DIR: "D:/st" } }).replace(/\\/g, "/"),
      "D:/st",
    );
    assert.equal(
      resolveStateDir({ ...base, env: { MODELTALLY_STATE_DIR: "" } }).replace(/\\/g, "/"),
      "C:/home/.local/state/modeltally",
    );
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

  test("MODELTALLY_DATA_DIR overrides the directory", () => {
    assert.equal(
      norm(resolvePaths({ ...base, env: { MODELTALLY_DATA_DIR: "D:/data" } }).sidecarDbPath),
      "D:/data/modeltally.db",
    );
  });

  test("empty MODELTALLY_DATA_DIR falls back to the standard default", () => {
    assert.equal(
      norm(resolvePaths({ ...base, env: { MODELTALLY_DATA_DIR: "" } }).sidecarDbPath),
      "C:/home/.local/share/modeltally/modeltally.db",
    );
  });

  test("MODELTALLY_DB wins over the default; double-T spellings are ignored", () => {
    assert.equal(
      resolvePaths({ ...base, env: { MODELTALLY_DB: "C:/canon.db" } }).sidecarDbPath,
      "C:/canon.db",
    );
    assert.equal(
      norm(resolvePaths({ ...base, env: { MODELTTALLY_DB: "C:/legacy.db" } }).sidecarDbPath),
      "C:/home/.local/share/modeltally/modeltally.db",
    );
  });

  test("empty explicit sidecar falls back to env then default", () => {
    assert.equal(resolvePaths({ ...base, explicitSidecarPath: "", env: { MODELTALLY_DB: "C:/canon.db" } }).sidecarDbPath, "C:/canon.db");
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

  test("catalog fetch follows same-origin redirects with bounded manual policy", async () => {
    const calls: string[] = [];
    const snap = await fetchCatalogSnapshot({
      sourceKind: "go",
      url: "https://example.com/v1/models",
      fetchedAtMs: 1000,
      randomBytes: (n) => new Uint8Array(n),
      fetchFn: async (target, init) => {
        calls.push(target);
        assert.equal(init?.redirect, "manual");
        assert.ok(init?.signal instanceof AbortSignal);
        if (calls.length === 1) {
          return { ok: false, status: 302, headers: { get: () => "/v2/models" }, text: async () => "" };
        }
        return {
          ok: true, status: 200,
          text: async () => JSON.stringify({
            data: [{ id: "m1", cost: { text: { input: { price: 1 }, output: { price: 2 } } } }],
          }),
        };
      },
    });
    assert.equal(calls.length, 2);
    assert.equal(calls[1], "https://example.com/v2/models");
    assert.equal(snap.models.length, 1);
  });

  test("catalog fetch rejects cross-origin redirects and oversized payloads", async () => {
    await assert.rejects(fetchCatalogSnapshot({
      sourceKind: "go",
      url: "https://example.com/v1/models",
      fetchedAtMs: 1000,
      fetchFn: async () => ({
        ok: false, status: 307,
        headers: { get: () => "https://evil.example/steal" },
        text: async () => "",
      }),
    }), /another origin/);
    await assert.rejects(fetchCatalogSnapshot({
      sourceKind: "go",
      url: "https://example.com/v1/models",
      fetchedAtMs: 1000,
      fetchFn: async () => ({
        ok: true, status: 200,
        text: async () => " ".repeat(CATALOG_MAX_BYTES + 1),
      }),
    }), /exceeded/);
    // With a streaming body the cap is enforced while reading, never by
    // buffering the whole text first.
    let textRead = false;
    await assert.rejects(fetchCatalogSnapshot({
      sourceKind: "go",
      url: "https://example.com/v1/models",
      fetchedAtMs: 1000,
      fetchFn: async () => ({
        ok: true, status: 200,
        body: new ReadableStream({
          start(controller) {
            controller.enqueue(new Uint8Array(CATALOG_MAX_BYTES + 1));
            controller.close();
          },
        }),
        text: async () => { textRead = true; return ""; },
      }),
    }), /exceeded/);
    assert.equal(textRead, false);
  });
});
