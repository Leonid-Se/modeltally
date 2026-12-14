import assert from "node:assert/strict";
import { describe, test } from "node:test";

import {
  asDeviceId,
  asUlid,
  createUlid,
  isUlid,
  messageKey,
  ulidTimestampMs,
} from "../../src/domain/identity.js";

const EXAMPLE = "01ARZ3NDEKTSV4RRFFQ69G5FAV";

describe("ULID validation", () => {
  test("asUlid normalizes case and surrounding whitespace", () => {
    assert.equal(asUlid(" 01arz3ndektsv4rrffq69g5fav "), EXAMPLE);
    assert.equal(asUlid(EXAMPLE), EXAMPLE);
  });

  test("asUlid rejects bad length, excluded letters and oversized timestamp", () => {
    assert.throws(() => asUlid("01ARZ3NDEKTSV4RRFFQ69G5FA"), RangeError);
    assert.throws(() => asUlid("01ARZ3NDEKTSV4RRFFQ69G5FAU"), RangeError);
    assert.throws(() => asUlid("81ARZ3NDEKTSV4RRFFQ69G5FAV"), RangeError);
    assert.throws(() => asUlid(""), RangeError);
  });

  test("isUlid is exact-format only, without normalization", () => {
    assert.equal(isUlid(EXAMPLE), true);
    assert.equal(isUlid(EXAMPLE.toLowerCase()), false);
    assert.equal(isUlid(` ${EXAMPLE} `), false);
    assert.equal(isUlid(123), false);
    assert.equal(isUlid(undefined), false);
  });

  test("ulidTimestampMs decodes the first 10 characters", () => {
    const fromLower = ulidTimestampMs(asUlid(EXAMPLE.toLowerCase()));
    const fromUpper = ulidTimestampMs(asUlid(EXAMPLE));
    assert.equal(fromLower, fromUpper);
    assert.equal(fromUpper, 1469922850259);
  });
});

describe("ULID generation", () => {
  test("createUlid round-trips the timestamp and stays time-ordered", () => {
    const ts = Date.UTC(2026, 11, 14, 12, 34, 56);
    const id = createUlid(ts, new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]));
    assert.equal(isUlid(id), true);
    assert.equal(ulidTimestampMs(id), ts);
    const later = createUlid(ts + 1000, new Uint8Array(10));
    assert.ok(later > id, "later ULID must sort after earlier ULID");
    assert.throws(() => createUlid(-1, new Uint8Array(10)), RangeError);
    assert.throws(() => createUlid(ts, new Uint8Array(9)), RangeError);
    assert.throws(() => createUlid(2 ** 48, new Uint8Array(10)), RangeError);
  });
});

describe("device and message keys", () => {
  test("asDeviceId accepts ULIDs", () => {
    assert.equal(asDeviceId(EXAMPLE), EXAMPLE);
    assert.throws(() => asDeviceId("device-1"), RangeError);
  });

  test("messageKey trims the id and rejects empty", () => {
    const deviceId = asDeviceId(EXAMPLE);
    assert.deepEqual(messageKey(deviceId, " msg_abc "), {
      deviceId: EXAMPLE,
      messageId: "msg_abc",
    });
    assert.throws(() => messageKey(deviceId, "  "), RangeError);
  });
});
