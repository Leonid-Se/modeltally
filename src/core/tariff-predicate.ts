// Bounded, data-only predicates for dated tariff rules. Unknown inputs
// remain unknown; this module does not execute source-provided code.

export type Truth = true | false | "unknown";
export type Scalar = string | number | boolean | null;
export type TariffPredicate =
  | { readonly op: "all" | "any"; readonly args: readonly TariffPredicate[] }
  | { readonly op: "not"; readonly arg: TariffPredicate }
  | { readonly op: "eq"; readonly field: string; readonly value: Scalar };

const MAX_DEPTH = 32;
const MAX_NODES = 1024;
const MAX_FIELD_LENGTH = 200;
const MAX_VALUE_LENGTH = 4096;

/** Validate untrusted serialized data before evaluation. */
export function parseTariffPredicate(input: unknown): TariffPredicate {
  let count = 0;
  const visit = (node: unknown, depth: number): TariffPredicate => {
    if (++count > MAX_NODES || depth > MAX_DEPTH) {
      throw new RangeError("tariff predicate: complexity limit exceeded");
    }
    if (node === null || typeof node !== "object" || Array.isArray(node)) {
      throw new RangeError("tariff predicate: expected object");
    }
    const obj = node as Record<string, unknown>;
    const keys = Object.keys(obj);
    if (obj["op"] === "all" || obj["op"] === "any") {
      if (keys.length !== 2 || !Array.isArray(obj["args"]) || obj["args"].length === 0) {
        throw new RangeError("tariff predicate: invalid operands");
      }
      return { op: obj["op"], args: obj["args"].map((arg: unknown) => visit(arg, depth + 1)) };
    }
    if (obj["op"] === "not") {
      if (keys.length !== 2 || !Object.hasOwn(obj, "arg")) {
        throw new RangeError("tariff predicate: invalid not");
      }
      return { op: "not", arg: visit(obj["arg"], depth + 1) };
    }
    if (obj["op"] === "eq") {
      const field = obj["field"];
      const value = obj["value"];
      if (
        keys.length !== 3 || typeof field !== "string" ||
        field.length === 0 || field.length > MAX_FIELD_LENGTH ||
        !(value === null || typeof value === "boolean" ||
          (typeof value === "string" && value.length <= MAX_VALUE_LENGTH) ||
          (typeof value === "number" && Number.isSafeInteger(value)))
      ) {
        throw new RangeError("tariff predicate: invalid comparison");
      }
      return { op: "eq", field, value };
    }
    throw new RangeError("tariff predicate: unsupported operator");
  };
  return visit(input, 0);
}

export function evaluateTariffPredicate(
  predicate: TariffPredicate,
  inputs: Readonly<Record<string, Scalar | undefined>>,
): Truth {
  if (predicate.op === "eq") {
    if (!Object.hasOwn(inputs, predicate.field) || inputs[predicate.field] === undefined) {
      return "unknown";
    }
    return inputs[predicate.field] === predicate.value;
  }
  if (predicate.op === "not") {
    const result = evaluateTariffPredicate(predicate.arg, inputs);
    return result === "unknown" ? result : !result;
  }
  const results = predicate.args.map((arg) => evaluateTariffPredicate(arg, inputs));
  if (predicate.op === "all") {
    return results.includes(false) ? false : results.includes("unknown") ? "unknown" : true;
  }
  return results.includes(true) ? true : results.includes("unknown") ? "unknown" : false;
}
