// Money and allowance amounts in their native units.
//
// Four different "dollars" stay separate by type: subscription price
// (USD micros per month), balance (USD micros), list price (USD micros
// per million tokens) and plan allowance units. Amounts are scaled
// integers (bigint); there is no floating point and no rounding until
// presentation. Generic helpers are constrained to a single branded
// type, so amounts of different units cannot be added together.

export const USD_MICROS_PER_DOLLAR = 1_000_000n;

/** Subscription price per month, in USD micros (1 dollar = 1,000,000). */
export type SubscriptionUsdMicros = bigint & {
  readonly __modeltallyUnit: "subscription-usd-micros-per-month";
};

/** Balance money, in USD micros. */
export type BalanceUsdMicros = bigint & {
  readonly __modeltallyUnit: "balance-usd-micros";
};

/** List price, in USD micros per million tokens. */
export type ListUsdMicrosPerMillionTokens = bigint & {
  readonly __modeltallyUnit: "list-usd-micros-per-million-tokens";
};

/** Plan allowance in its native integer units (e.g. Go points). */
export type AllowanceUnits = bigint & {
  readonly __modeltallyUnit: "allowance-units";
};

export type AnyMoneyAmount =
  | SubscriptionUsdMicros
  | BalanceUsdMicros
  | ListUsdMicrosPerMillionTokens
  | AllowanceUnits;

export type AnyUsdMicros = SubscriptionUsdMicros | BalanceUsdMicros;

function toNonNegativeBigInt(value: bigint | number, label: string): bigint {
  if (typeof value === "number") {
    if (!Number.isSafeInteger(value)) {
      throw new RangeError(`money: ${label} must be a safe integer or bigint`);
    }
    value = BigInt(value);
  }
  if (value < 0n) {
    throw new RangeError(`money: ${label} must not be negative`);
  }
  return value;
}

export function subscriptionPriceUsdMicros(
  value: bigint | number,
): SubscriptionUsdMicros {
  return toNonNegativeBigInt(
    value,
    "subscription price",
  ) as SubscriptionUsdMicros;
}

export function balanceUsdMicros(value: bigint | number): BalanceUsdMicros {
  return toNonNegativeBigInt(value, "balance") as BalanceUsdMicros;
}

export function listPriceUsdMicrosPerMillionTokens(
  value: bigint | number,
): ListUsdMicrosPerMillionTokens {
  return toNonNegativeBigInt(
    value,
    "list price",
  ) as ListUsdMicrosPerMillionTokens;
}

export function allowanceUnits(value: bigint | number): AllowanceUnits {
  return toNonNegativeBigInt(value, "allowance") as AllowanceUnits;
}

const DECIMAL_RE = /^(\d+)(?:\.(\d+))?(?:[eE]([+-]?\d+))?$/;

/**
 * Parses a non-negative decimal string (including exponent notation,
 * as produced by JS Number-to-string for per-token prices like
 * "3e-6") into USD micros, exactly, by shifting the decimal point
 * over the digit string. No floating point is involved.
 */
function parseUsdMicros(text: string, label: string): bigint {
  const match = DECIMAL_RE.exec(text.trim());
  if (match === null) {
    throw new RangeError(`money: invalid ${label} amount: ${JSON.stringify(text)}`);
  }
  const exponent = match[3] !== undefined ? Number(match[3]) : 0;
  if (!Number.isSafeInteger(exponent) || Math.abs(exponent) > 1000) {
    throw new RangeError(`money: ${label} exponent out of range: ${JSON.stringify(text)}`);
  }
  const digits = ((match[1] as string) + (match[2] ?? "")).replace(/^0+(?=\d)/, "");
  // value = digits * 10^(exponent - fractionLen); micros = value * 10^6
  const scale = exponent - (match[2] ?? "").length + 6;
  const mantissa = BigInt(digits === "" ? "0" : digits);
  if (scale >= 0) {
    return mantissa * 10n ** BigInt(scale);
  }
  const divisor = 10n ** BigInt(-scale);
  if (mantissa % divisor !== 0n) {
    throw new RangeError(
      `money: ${label} has more than 6 fractional digits and would require rounding: ${JSON.stringify(text)}`,
    );
  }
  return mantissa / divisor;
}

export function parseSubscriptionPriceUsd(text: string): SubscriptionUsdMicros {
  return parseUsdMicros(text, "subscription price") as SubscriptionUsdMicros;
}

export function parseBalanceUsd(text: string): BalanceUsdMicros {
  return parseUsdMicros(text, "balance") as BalanceUsdMicros;
}

/** Parses a USD-per-million-tokens price, e.g. "3.00". */
export function parseListPriceUsdPerMillionTokens(
  text: string,
): ListUsdMicrosPerMillionTokens {
  return parseUsdMicros(
    text,
    "list price",
  ) as ListUsdMicrosPerMillionTokens;
}

/** Parses integer allowance units; fractional points are not accepted here. */
export function parseAllowanceUnits(text: string): AllowanceUnits {
  const trimmed = text.trim();
  if (!/^\d+$/.test(trimmed)) {
    throw new RangeError(
      `money: allowance units must be a non-negative integer: ${JSON.stringify(text)}`,
    );
  }
  return BigInt(trimmed) as AllowanceUnits;
}

export function addMoney<U extends AnyMoneyAmount>(a: U, b: NoInfer<U>): U {
  return (a + b) as unknown as U;
}

/** May go negative (adjustments/credits); constructors reject negatives. */
export function subMoney<U extends AnyMoneyAmount>(a: U, b: NoInfer<U>): U {
  return (a - b) as unknown as U;
}

/**
 * Exact integer sum; no rounding. Empty sum is zero of the same unit.
 * Overloads pin the element unit: a heterogeneous array (which would
 * otherwise infer the union of units) does not compile.
 */
export function sumMoney(values: Iterable<SubscriptionUsdMicros>): SubscriptionUsdMicros;
export function sumMoney(values: Iterable<BalanceUsdMicros>): BalanceUsdMicros;
export function sumMoney(
  values: Iterable<ListUsdMicrosPerMillionTokens>,
): ListUsdMicrosPerMillionTokens;
export function sumMoney(values: Iterable<AllowanceUnits>): AllowanceUnits;
export function sumMoney<U extends AnyMoneyAmount>(
  values: Iterable<U>,
): U {
  let total = 0n;
  for (const value of values) {
    total += value;
  }
  return total as unknown as U;
}

export function compareMoney<U extends AnyMoneyAmount>(
  a: U,
  b: NoInfer<U>,
): -1 | 0 | 1 {
  return a < b ? -1 : a > b ? 1 : 0;
}

export function isZeroMoney<U extends AnyMoneyAmount>(a: U): boolean {
  return a === 0n;
}

function formatMicrosExact(amount: bigint): string {
  const negative = amount < 0n;
  const abs = negative ? -amount : amount;
  const whole = abs / USD_MICROS_PER_DOLLAR;
  const fraction = (abs % USD_MICROS_PER_DOLLAR)
    .toString()
    .padStart(6, "0")
    .replace(/0+$/, "");
  const body = fraction === "" ? `${whole}` : `${whole}.${fraction}`;
  return negative ? `-${body}` : body;
}

/** Exact decimal rendering (no rounding): up to 6 fractional digits. */
export function formatUsdMicrosExact(amount: AnyUsdMicros): string {
  return formatMicrosExact(amount);
}

/** Exact decimal rendering of a per-million-tokens list rate. */
export function formatListPricePerMillionTokensExact(
  amount: ListUsdMicrosPerMillionTokens,
): string {
  return formatMicrosExact(amount);
}

function formatMicrosRounded(amount: bigint, fractionDigits: number): string {
  if (!Number.isInteger(fractionDigits) || fractionDigits < 0 || fractionDigits > 6) {
    throw new RangeError("money: fractionDigits must be an integer between 0 and 6");
  }
  const negative = amount < 0n;
  const abs = negative ? -amount : amount;
  const divisor = 10n ** BigInt(6 - fractionDigits);
  let quotient = abs / divisor;
  const remainder = abs % divisor;
  const twice = remainder * 2n;
  if (twice > divisor || (twice === divisor && quotient % 2n === 1n)) {
    quotient += 1n;
  }
  const digits = quotient.toString().padStart(fractionDigits + 1, "0");
  const body =
    fractionDigits === 0
      ? digits
      : `${digits.slice(0, -fractionDigits)}.${digits.slice(-fractionDigits)}`;
  return negative && quotient !== 0n ? `-${body}` : body;
}

/**
 * Presentation rounding (half-even) to `fractionDigits` (default 2 cents).
 * This is the only place values are rounded; stored/totalled amounts
 * always stay exact scaled integers.
 */
export function formatUsdMicrosRounded(
  amount: AnyUsdMicros,
  fractionDigits = 2,
): string {
  return formatMicrosRounded(amount, fractionDigits);
}

export function formatListPricePerMillionTokensRounded(
  amount: ListUsdMicrosPerMillionTokens,
  fractionDigits = 2,
): string {
  return formatMicrosRounded(amount, fractionDigits);
}

/** Why a price/cost is unknown. Unknown is labelled, never zero. */
export type UnknownPriceReason =
  | "before_first_snapshot"
  | "unknown_model"
  | "unknown_token_semantics"
  | "unknown_tariff_rule";

export type MaybePriced<T> =
  | { readonly status: "priced"; readonly amount: T }
  | { readonly status: "unknown"; readonly reason: UnknownPriceReason };

export function pricedAmount<T>(amount: T): MaybePriced<T> {
  return { status: "priced", amount };
}

export function unknownPrice<T>(reason: UnknownPriceReason): MaybePriced<T> {
  return { status: "unknown", reason };
}

/**
 * Sums priced amounts exactly. If any input is unknown the result is
 * unknown (with the first unknown reason): a partial sum is never
 * silently presented as a total. Overloads pin the element unit, as
 * in `sumMoney`: mixing units does not compile.
 */
export function sumPricedMoney(
  values: Iterable<MaybePriced<SubscriptionUsdMicros>>,
): MaybePriced<SubscriptionUsdMicros>;
export function sumPricedMoney(
  values: Iterable<MaybePriced<BalanceUsdMicros>>,
): MaybePriced<BalanceUsdMicros>;
export function sumPricedMoney(
  values: Iterable<MaybePriced<ListUsdMicrosPerMillionTokens>>,
): MaybePriced<ListUsdMicrosPerMillionTokens>;
export function sumPricedMoney(
  values: Iterable<MaybePriced<AllowanceUnits>>,
): MaybePriced<AllowanceUnits>;
export function sumPricedMoney<U extends AnyMoneyAmount>(
  values: Iterable<MaybePriced<U>>,
): MaybePriced<U> {
  let total = 0n;
  for (const value of values) {
    if (value.status === "unknown") {
      return { status: "unknown", reason: value.reason };
    }
    total += value.amount;
  }
  return { status: "priced", amount: total as unknown as U };
}
