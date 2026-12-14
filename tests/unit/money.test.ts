import assert from "node:assert/strict";
import { describe, test } from "node:test";

import type {
  BalanceUsdMicros,
  MaybePriced,
} from "../../src/domain/money.js";
import {
  addMoney,
  allowanceUnits,
  balanceUsdMicros,
  compareMoney,
  formatListPricePerMillionTokensExact,
  formatListPricePerMillionTokensRounded,
  formatUsdMicrosExact,
  formatUsdMicrosRounded,
  isZeroMoney,
  listPriceUsdMicrosPerMillionTokens,
  parseAllowanceUnits,
  parseBalanceUsd,
  parseListPriceUsdPerMillionTokens,
  parseSubscriptionPriceUsd,
  pricedAmount,
  subMoney,
  sumMoney,
  sumPricedMoney,
  subscriptionPriceUsdMicros,
  unknownPrice,
} from "../../src/domain/money.js";

describe("money constructors", () => {
  test("accept bigint and safe-integer number", () => {
    assert.equal(balanceUsdMicros(1500), 1500n);
    assert.equal(balanceUsdMicros(1500n), 1500n);
  });

  test("reject negative and non-integer amounts", () => {
    assert.throws(() => balanceUsdMicros(-1), RangeError);
    assert.throws(() => balanceUsdMicros(1.5), RangeError);
    assert.throws(() => allowanceUnits(Number.MAX_SAFE_INTEGER + 1), RangeError);
  });
});

describe("money parsing (exact, no silent rounding)", () => {
  test("parses dollars to micros", () => {
    assert.equal(parseBalanceUsd("1"), 1_000_000n);
    assert.equal(parseBalanceUsd("1.5"), 1_500_000n);
    assert.equal(parseBalanceUsd("0.000001"), 1n);
    assert.equal(parseSubscriptionPriceUsd("20.00"), 20_000_000n);
    assert.equal(parseListPriceUsdPerMillionTokens("3"), 3_000_000n);
    assert.equal(parseListPriceUsdPerMillionTokens("0.15"), 150_000n);
  });

  test("rejects more than 6 fractional digits instead of rounding", () => {
    assert.throws(() => parseBalanceUsd("0.0000001"), RangeError);
    assert.throws(() => parseListPriceUsdPerMillionTokens("1.1234567"), RangeError);
  });

  test("rejects signs and junk; expands exponent notation exactly", () => {
    for (const bad of ["-1", "+1", "", "abc", "1.", ".5", "1,5", "1e", "e-6", "NaN", "1e-30", "0.0000001"]) {
      assert.throws(() => parseBalanceUsd(bad), RangeError, bad);
    }
    // Exponent forms JS produces for small per-token prices.
    assert.equal(parseBalanceUsd("3e-6"), 3n);
    assert.equal(parseBalanceUsd("1.5e3"), 1_500_000_000n);
    assert.throws(() => parseBalanceUsd("1e-7"), RangeError); // 0.1 micro: not representable
    assert.throws(() => parseBalanceUsd("2.5E-8"), RangeError);
  });

  test("allowance units parse as integers only", () => {
    assert.equal(parseAllowanceUnits("1500"), 1500n);
    assert.throws(() => parseAllowanceUnits("1.5"), RangeError);
    assert.throws(() => parseAllowanceUnits("-3"), RangeError);
  });
});

describe("money arithmetic in one native unit", () => {
  test("add/sub/compare/zero within a unit", () => {
    const a = balanceUsdMicros(250);
    const b = balanceUsdMicros(100);
    assert.equal(addMoney(a, b), balanceUsdMicros(350));
    assert.equal(subMoney(a, b), balanceUsdMicros(150));
    assert.equal(compareMoney(a, b), 1);
    assert.equal(compareMoney(b, a), -1);
    assert.equal(compareMoney(a, balanceUsdMicros(250)), 0);
    assert.equal(isZeroMoney(subMoney(a, a)), true);
    assert.equal(isZeroMoney(a), false);
  });

  test("sums are exact scaled integers, no rounding on totals", () => {
    // 3 x 1 micro sums to exactly 3 micros; nothing is rounded away.
    const parts = [balanceUsdMicros(1), balanceUsdMicros(1), balanceUsdMicros(1)];
    assert.equal(sumMoney(parts), balanceUsdMicros(3));
    assert.equal(sumMoney([] as readonly ReturnType<typeof balanceUsdMicros>[]), 0n);
    const many: BalanceUsdMicros[] = Array.from({ length: 1000 }, () =>
      balanceUsdMicros(1),
    );
    assert.equal(sumMoney(many), 1000n);
  });
});

describe("money presentation", () => {
  test("exact formatting renders up to 6 fractional digits", () => {
    assert.equal(formatUsdMicrosExact(balanceUsdMicros(1_500_000)), "1.5");
    assert.equal(formatUsdMicrosExact(balanceUsdMicros(1)), "0.000001");
    assert.equal(formatUsdMicrosExact(balanceUsdMicros(0)), "0");
    assert.equal(formatUsdMicrosExact(subscriptionPriceUsdMicros(20_000_000)), "20");
    assert.equal(
      formatListPricePerMillionTokensExact(listPriceUsdMicrosPerMillionTokens(150_000)),
      "0.15",
    );
  });

  test("rounded presentation uses half-even at 2 digits by default", () => {
    // 1.005 -> 1.00 (half-even down), 1.015 -> 1.02 (half-even up)
    assert.equal(formatUsdMicrosRounded(balanceUsdMicros(1_005_000)), "1.00");
    assert.equal(formatUsdMicrosRounded(balanceUsdMicros(1_015_000)), "1.02");
    assert.equal(formatUsdMicrosRounded(balanceUsdMicros(1_004_999)), "1.00");
    assert.equal(formatUsdMicrosRounded(balanceUsdMicros(1_005_001)), "1.01");
  });

  test("rounded presentation supports other digit counts and negatives", () => {
    assert.equal(formatUsdMicrosRounded(balanceUsdMicros(2_500_000), 0), "2");
    assert.equal(formatUsdMicrosRounded(balanceUsdMicros(3_500_000), 0), "4");
    assert.equal(formatUsdMicrosRounded(balanceUsdMicros(1_234_567), 6), "1.234567");
    assert.equal(formatUsdMicrosRounded(subMoney(balanceUsdMicros(0), balanceUsdMicros(1_005_000))), "-1.00");
    assert.equal(formatUsdMicrosRounded(subMoney(balanceUsdMicros(0), balanceUsdMicros(1))), "0.00");
    assert.throws(() => formatUsdMicrosRounded(balanceUsdMicros(1), 7), RangeError);
  });

  test("parse and exact format round-trip", () => {
    for (const text of ["0", "0.000001", "12.34", "999999.999999"]) {
      assert.equal(formatUsdMicrosExact(parseBalanceUsd(text)), text);
    }
    assert.equal(
      formatListPricePerMillionTokensRounded(parseListPriceUsdPerMillionTokens("3.005")),
      "3.00",
    );
  });
});

describe("native units cannot be mixed (type level)", () => {
  test("binary ops, sums and priced sums reject mixed units at compile time", () => {
    // @ts-expect-error balance + subscription price must not compile
    addMoney(balanceUsdMicros(1), subscriptionPriceUsdMicros(1));
    // @ts-expect-error heterogeneous sum must not compile
    sumMoney([balanceUsdMicros(1), subscriptionPriceUsdMicros(1)]);
    // @ts-expect-error heterogeneous priced sum must not compile
    sumPricedMoney([
      pricedAmount(balanceUsdMicros(1)),
      pricedAmount(subscriptionPriceUsdMicros(1)),
    ]);
    // @ts-expect-error compare across units must not compile
    compareMoney(balanceUsdMicros(1), allowanceUnits(1));
  });
});

describe("unknown price stays unknown, never zero", () => {
  test("sum of priced amounts is priced and exact", () => {
    const result = sumPricedMoney([
      pricedAmount(balanceUsdMicros(100)),
      pricedAmount(balanceUsdMicros(23)),
    ]);
    assert.deepEqual(result, { status: "priced", amount: 123n });
  });

  test("any unknown input makes the sum unknown with its reason", () => {
    const result = sumPricedMoney([
      pricedAmount(balanceUsdMicros(100)),
      unknownPrice<BalanceUsdMicros>("before_first_snapshot"),
    ]);
    assert.deepEqual(result, { status: "unknown", reason: "before_first_snapshot" });
    assert.notEqual(result.status, "priced");
  });

  test("empty sum is a priced zero only when nothing was unknown", () => {
    const empty: readonly MaybePriced<BalanceUsdMicros>[] = [];
    assert.deepEqual(sumPricedMoney(empty), { status: "priced", amount: 0n });
  });
});
