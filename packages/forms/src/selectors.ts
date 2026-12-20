// Server-side selector validation (design §4.6 table). The server
// validates names, presence, bounds, syntax and combinations
// independently of the browser; failures never echo raw values.

import { isOpaqueId, type OpaqueId } from "./contract.js";
import { isSelectorField, type SelectorField } from "./messages.js";
import { STATUS_SECTION_NAMES, type StatusSectionName } from "./contract.js";
import {
  spendQueryComboValid, statusQueryComboValid, transferQueryComboValid,
} from "./routes.js";

export type QueryParse =
  | { readonly ok: true; readonly params: ReadonlyMap<string, string> }
  | { readonly ok: false; readonly field: SelectorField };

const MALFORMED_PERCENT = /%(?![0-9A-Fa-f]{2})/;

/** Parse a raw query string; repeated keys are invalid. */
export function parseRawQuery(rawSearch: string): QueryParse {
  const raw = rawSearch.startsWith("?") ? rawSearch.slice(1) : rawSearch;
  if (MALFORMED_PERCENT.test(raw)) return { ok: false, field: "selector" };
  const params = new Map<string, string>();
  if (raw === "") return { ok: true, params };
  const parsed = new URLSearchParams(raw);
  for (const [key, value] of parsed) {
    if (params.has(key)) {
      return { ok: false, field: isSelectorField(key) ? key : "selector" };
    }
    params.set(key, value);
  }
  return { ok: true, params };
}

export function fieldForKey(key: string): SelectorField {
  return isSelectorField(key) ? key : "selector";
}

/** First key outside the allowed set, mapped to a closed field code. */
export function firstUnknownKey(
  params: ReadonlyMap<string, string>,
  allowed: readonly string[],
): SelectorField | undefined {
  for (const key of params.keys()) {
    if (!allowed.includes(key)) return fieldForKey(key);
  }
  return undefined;
}

export function isBoundedToken(value: string): boolean {
  if (value.length === 0 || value.length > 256) return false;
  // No leading/trailing whitespace, no control characters.
  if (value !== value.trim()) return false;
  for (const ch of value) {
    const code = ch.codePointAt(0) ?? 0;
    if (code < 0x20 || code === 0x7f) return false;
  }
  return true;
}

const ISO_RE = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(\.\d+)?(Z|[+-]\d{2}:\d{2})$/;

/**
 * Strict ISO 8601 timestamp with explicit offset -> safe UTC ms.
 * Rejects normalized dates (2026-02-30), missing offsets, unsafe or
 * pre-epoch values.
 */
export function parseIsoTimestampMs(value: string): number | undefined {
  const m = ISO_RE.exec(value);
  if (m === null) return undefined;
  const year = Number(m[1]), month = Number(m[2]), day = Number(m[3]);
  const hour = Number(m[4]), minute = Number(m[5]), second = Number(m[6]);
  if (month < 1 || month > 12 || day < 1 || day > 31 || hour > 23 || minute > 59 || second > 60) {
    return undefined;
  }
  const utcMs = Date.UTC(year, month - 1, day, hour, minute, second);
  const d = new Date(utcMs);
  if (d.getUTCFullYear() !== year || d.getUTCMonth() !== month - 1 || d.getUTCDate() !== day ||
      d.getUTCHours() !== hour || d.getUTCMinutes() !== minute || d.getUTCSeconds() !== second) {
    return undefined;
  }
  const offset = m[8] as string;
  let offsetMs = 0;
  if (offset !== "Z") {
    const sign = offset.startsWith("-") ? -1 : 1;
    const oh = Number(offset.slice(1, 3)), om = Number(offset.slice(4, 6));
    if (oh > 23 || om > 59) return undefined;
    offsetMs = sign * (oh * 3_600_000 + om * 60_000);
  }
  let fracMs = 0;
  if (m[7] !== undefined) {
    const digits = m[7].slice(1);
    fracMs = Number(digits.slice(0, 3).padEnd(3, "0"));
    // Sub-millisecond precision cannot be represented; reject rather
    // than silently truncate a stated instant.
    if (digits.length > 3 && /[1-9]/.test(digits.slice(3))) return undefined;
  }
  const result = utcMs - offsetMs + fracMs;
  if (!Number.isSafeInteger(result) || result < 0) return undefined;
  return result;
}

export function parseOpaqueIdParam(
  params: ReadonlyMap<string, string>,
  name: string,
): { readonly ok: true; readonly value: OpaqueId } | { readonly ok: false; readonly field: SelectorField } {
  const value = params.get(name);
  if (value === undefined || !isOpaqueId(value)) {
    return { ok: false, field: fieldForKey(name) };
  }
  return { ok: true, value };
}

export type StatusSelectors =
  | { readonly kind: "summary" }
  | { readonly kind: "section"; readonly section: StatusSectionName }
  | { readonly kind: "catalogDetail"; readonly id: OpaqueId }
  | { readonly kind: "invalid"; readonly field: SelectorField };

export function parseStatusSelectors(params: ReadonlyMap<string, string>): StatusSelectors {
  const unknown = firstUnknownKey(params, ["section", "id"]);
  if (unknown !== undefined) return { kind: "invalid", field: unknown };
  const asRecord: Record<string, string> = {};
  for (const [k, v] of params) asRecord[k] = v;
  if (!statusQueryComboValid(asRecord)) {
    return { kind: "invalid", field: params.has("id") ? "id" : "section" };
  }
  const section = params.get("section");
  if (section === undefined) return { kind: "summary" };
  if (!(STATUS_SECTION_NAMES as readonly string[]).includes(section)) {
    return { kind: "invalid", field: "section" };
  }
  const name = section as StatusSectionName;
  const id = params.get("id");
  if (id !== undefined) {
    if (!isOpaqueId(id)) return { kind: "invalid", field: "id" };
    return { kind: "catalogDetail", id };
  }
  return { kind: "section", section: name };
}

export { spendQueryComboValid, transferQueryComboValid };
