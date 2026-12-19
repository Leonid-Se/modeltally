// Go-provider token shape normalization (OpenCode V2 message data).
// Raw shape: tokens { input, output, reasoning, cache { read, write } }.
// Raw timestamps/counts are preserved upstream; nothing is clamped or
// converted silently — non-integer or negative values fail explicitly.

import {
  tokenCount,
  type TokenCount,
  type TokenKind,
} from "../domain/tokens.js";

export const NORM_GENERATION = "normgen-3";

export class TokenNormError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "TokenNormError";
  }
}

function readCount(container: unknown, key: string, path: string): bigint {
  if (container === null || typeof container !== "object") {
    throw new TokenNormError(`go tokens: ${path} is not an object`);
  }
  const value = (container as Record<string, unknown>)[key];
  if (value === undefined) return 0n; // absent optional count
  if (value === null) {
    // Present-but-null is malformed, not zero: null must never price.
    throw new TokenNormError(`go tokens: ${path}.${key} is null`);
  }
  if (typeof value === "number") {
    if (!Number.isSafeInteger(value) || value < 0) {
      throw new TokenNormError(`go tokens: ${path}.${key} must be a non-negative integer`);
    }
    return BigInt(value);
  }
  if (typeof value === "bigint") {
    if (value < 0n) {
      throw new TokenNormError(`go tokens: ${path}.${key} must not be negative`);
    }
    return value;
  }
  throw new TokenNormError(`go tokens: ${path}.${key} has unsupported type ${typeof value}`);
}

const SHAPE: ReadonlyArray<{ path: string; get: (t: unknown) => bigint; kind: TokenKind }> = [
  { path: "tokens.input", get: (t) => readCount(t, "input", "tokens"), kind: "input" },
  { path: "tokens.output", get: (t) => readCount(t, "output", "tokens"), kind: "output" },
  { path: "tokens.reasoning", get: (t) => readCount(t, "reasoning", "tokens"), kind: "reasoning" },
  {
    path: "tokens.cache.read",
    get: (t) => readCount(cacheOf(t), "read", "tokens.cache"),
    kind: "cache_read",
  },
  {
    path: "tokens.cache.write",
    get: (t) => readCount(cacheOf(t), "write", "tokens.cache"),
    kind: "cache_write",
  },
];

const TOKEN_KEYS = new Set(["input", "output", "reasoning", "cache"]);
const CACHE_KEYS = new Set(["read", "write"]);

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function assertKnownKeys(
  value: Record<string, unknown>,
  allowed: ReadonlySet<string>,
  path: string,
): void {
  for (const key of Object.keys(value)) {
    if (!allowed.has(key)) {
      throw new TokenNormError(`go tokens: unknown key ${path}.${key}`);
    }
  }
}

function cacheOf(tokens: unknown): unknown {
  if (!isPlainObject(tokens)) {
    throw new TokenNormError("go tokens: tokens is not a plain object");
  }
  const cache = tokens["cache"];
  if (cache === undefined) return {};
  if (cache === null) throw new TokenNormError("go tokens: tokens.cache is null");
  if (!isPlainObject(cache)) {
    throw new TokenNormError("go tokens: tokens.cache is not a plain object");
  }
  assertKnownKeys(cache, CACHE_KEYS, "tokens.cache");
  return cache;
}

/**
 * Normalizes a raw `tokens` object into canonical counts (unit "tokens").
 * Zero counts are omitted from the canonical set (the raw revision keeps
 * them). Reasoning stays its own kind; pricing decides its rate applies
 * the output price for Go.
 */
export function normalizeGoTokens(rawTokens: unknown): readonly TokenCount[] {
  if (!isPlainObject(rawTokens)) {
    throw new TokenNormError("go tokens: tokens is not a plain object");
  }
  assertKnownKeys(rawTokens, TOKEN_KEYS, "tokens");
  const out: TokenCount[] = [];
  for (const row of SHAPE) {
    const count = row.get(rawTokens);
    if (count > 0n) {
      out.push(tokenCount(row.kind, "tokens", count));
    }
  }
  return out;
}
