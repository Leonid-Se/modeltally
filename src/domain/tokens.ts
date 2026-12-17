// Canonical token counts, stored per (kind, unit) rather than as fixed
// columns, so multimodal kinds with different units are representable
// from day one. Counts of different units are never summed together.
// OpenCode V2 token shapes normalize into these counts later; provider
// differences are handled by pricing policy, not shape adapters.

export const TOKEN_KINDS = [
  "input",
  "output",
  "reasoning",
  "cache_read",
  "cache_write",
  "image",
  "audio",
  "pdf",
  "audio_output",
  "image_output",
  "video_output",
  "pdf_output",
  "tool_output",
] as const;

export type TokenKind = (typeof TOKEN_KINDS)[number];

/**
 * Canonical units. `character`/`minute`/`second`/`image` are the
 * catalog units observed in the public V2 payloads (Phase i); the
 * legacy plural `seconds`/`items` remain valid count units already
 * present in stored/derived data and are never merged with the
 * singular forms by the pricing matcher (exact unit match only).
 */
export const TOKEN_UNITS = [
  "tokens",
  "seconds",
  "items",
  "character",
  "minute",
  "second",
  "image",
] as const;

export type TokenUnit = (typeof TOKEN_UNITS)[number];

export interface TokenCount {
  readonly kind: TokenKind;
  readonly unit: TokenUnit;
  /** Non-negative exact count (tokens, seconds or items, per `unit`). */
  readonly count: bigint;
}

function toNonNegativeCount(value: bigint | number): bigint {
  if (typeof value === "number") {
    if (!Number.isSafeInteger(value)) {
      throw new RangeError("tokens: count must be a safe integer or bigint");
    }
    value = BigInt(value);
  }
  if (value < 0n) {
    throw new RangeError("tokens: count must not be negative");
  }
  return value;
}

export function tokenCount(
  kind: TokenKind,
  unit: TokenUnit,
  count: bigint | number,
): TokenCount {
  if (!(TOKEN_KINDS as readonly string[]).includes(kind)) {
    throw new RangeError(`tokens: unknown kind: ${JSON.stringify(kind)}`);
  }
  if (!(TOKEN_UNITS as readonly string[]).includes(unit)) {
    throw new RangeError(`tokens: unknown unit: ${JSON.stringify(unit)}`);
  }
  return { kind, unit, count: toNonNegativeCount(count) };
}

/**
 * Merges counts sharing (kind, unit) by exact summation, preserving
 * first-seen order. Different units are kept separate.
 */
export function mergeTokenCounts(
  counts: Iterable<TokenCount>,
): readonly TokenCount[] {
  const merged = new Map<string, TokenCount>();
  for (const entry of counts) {
    const key = `${entry.kind}\u0000${entry.unit}`;
    const existing = merged.get(key);
    if (existing === undefined) {
      merged.set(key, entry);
    } else {
      merged.set(key, { ...existing, count: existing.count + entry.count });
    }
  }
  return [...merged.values()];
}

/** Exact total for one (kind, unit); 0n means no such count was recorded. */
export function totalTokenCount(
  counts: Iterable<TokenCount>,
  kind: TokenKind,
  unit: TokenUnit,
): bigint {
  let total = 0n;
  for (const entry of counts) {
    if (entry.kind === kind && entry.unit === unit) {
      total += entry.count;
    }
  }
  return total;
}
