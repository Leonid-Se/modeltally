// Global identities for long-lived entities and export/merge keys.
// Long-lived entities carry ULIDs; database rowids stay internal keys.
// Message uniqueness is composite: (source device, message id).

const ULID_ALPHABET = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";
const ULID_RE = /^[0-9A-HJKMNP-TV-Z]{26}$/;

export type Ulid = string & { readonly __modeltallyId: "ulid" };

/** ULID of a long-lived exportable entity. */
export type EntityId = Ulid;

/** Installation/device identity carried by exports. */
export type DeviceId = string & { readonly __modeltallyId: "device-id" };

export function isUlidFormat(value: string): boolean {
  // First character encodes the top bits of the 48-bit timestamp and
  // must be 0-7 for the timestamp to fit in 48 bits.
  return ULID_RE.test(value) && value.charAt(0) >= "0" && value.charAt(0) <= "7";
}

/** Validates and normalizes (uppercases) a ULID string. */
export function asUlid(value: string): Ulid {
  const normalized = value.trim().toUpperCase();
  if (!isUlidFormat(normalized)) {
    throw new RangeError(`identity: invalid ULID: ${JSON.stringify(value)}`);
  }
  return normalized as Ulid;
}

/**
 * Exact-format check without normalization: a string needing trim or
 * uppercasing is not a `Ulid` (use `asUlid` to normalize explicitly).
 */
export function isUlid(value: unknown): value is Ulid {
  return typeof value === "string" && isUlidFormat(value);
}

/**
 * Builds a ULID from a millisecond timestamp and 10 randomness bytes.
 * The caller supplies entropy (adapter uses crypto randomness); this
 * function stays pure and deterministic for a given input.
 */
export function createUlid(timestampMs: number, randomness: Uint8Array): Ulid {
  if (!Number.isSafeInteger(timestampMs) || timestampMs < 0 || timestampMs > 2 ** 48 - 1) {
    throw new RangeError("identity: timestampMs out of 48-bit ULID range");
  }
  if (randomness.length !== 10) {
    throw new RangeError("identity: randomness must be exactly 10 bytes");
  }
  let randomValue = 0n;
  for (const byte of randomness) {
    randomValue = (randomValue << 8n) | BigInt(byte);
  }
  let value = (BigInt(timestampMs) << 80n) | randomValue;
  let out = "";
  for (let i = 0; i < 26; i++) {
    out = ULID_ALPHABET[Number(value & 31n)] + out;
    value >>= 5n;
  }
  return out as Ulid;
}

/** Millisecond timestamp embedded in a ULID (first 10 characters). */
export function ulidTimestampMs(ulid: Ulid): number {
  const normalized = asUlid(ulid);
  let timestamp = 0n;
  for (const ch of normalized.slice(0, 10)) {
    timestamp = timestamp * 32n + BigInt(ULID_ALPHABET.indexOf(ch));
  }
  return Number(timestamp);
}

/** Device ids are ULIDs issued by ModelTally itself. */
export function asDeviceId(value: string): DeviceId {
  return asUlid(value) as unknown as DeviceId;
}

export interface MessageKey {
  readonly deviceId: DeviceId;
  readonly messageId: string;
}

/** Composite identity of a source message across merged devices. */
export function messageKey(deviceId: DeviceId, messageId: string): MessageKey {
  const id = messageId.trim();
  if (id === "") {
    throw new RangeError("identity: messageId must not be empty");
  }
  return { deviceId, messageId: id };
}
