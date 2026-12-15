// Go-provider token shape normalization (OpenCode V2 message data).
// Raw shape: tokens { input, output, reasoning, cache { read, write } }.
// Raw timestamps/counts are preserved upstream; nothing is clamped or
// converted silently — non-integer or negative values fail explicitly.

import {
  tokenCount,
  type TokenCount,
  type TokenKind,
} from "../domain/tokens.js";

export const GO_TOKEN_NORM_VERSION = "go-tokens-v2";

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
  if (value === undefined || value === null) {
    return 0n;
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

function cacheOf(tokens: unknown): unknown {
  if (tokens === null || typeof tokens !== "object") {
    throw new TokenNormError("go tokens: tokens is not an object");
  }
  return (tokens as Record<string, unknown>)["cache"] ?? {};
}

/**
 * Normalizes a raw `tokens` object into canonical counts (unit "tokens").
 * Zero counts are omitted from the canonical set (the raw revision keeps
 * them). Reasoning stays its own kind; pricing decides its rate applies
 * the output price for Go.
 */
export function normalizeGoTokens(rawTokens: unknown): readonly TokenCount[] {
  if (rawTokens === null || typeof rawTokens !== "object" || Array.isArray(rawTokens)) {
    throw new TokenNormError("go tokens: tokens is not an object");
  }
  const out: TokenCount[] = [];
  for (const row of SHAPE) {
    const count = row.get(rawTokens);
    if (count > 0n) {
      out.push(tokenCount(row.kind, "tokens", count));
    }
  }
  return out;
}
