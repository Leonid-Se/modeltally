// Deterministic, bounded selection of immutable corrections. This
// module selects one graph head in a single revision/basis scope; it
// deliberately does not choose between pricing bases or sum facts.

export interface CorrectionFact {
  readonly id: string;
  readonly revisionId: string;
  readonly basis: string;
  readonly recordedAtMs: number;
  readonly acceptedAtMs: number;
  readonly supersedesId?: string;
}

export type CorrectionSelection =
  | { readonly status: "selected"; readonly fact: CorrectionFact }
  | { readonly status: "unknown"; readonly reason: "no_fact" | "invalid_graph" | "conflict" };

const MAX_FACTS = 100_000;

/** Project either local knowledge or source-recorded knowledge as of
 * the given time. All inputs must belong to the same revision/basis;
 * disconnected or competing heads are conflicts, not last-write-wins. */
export function selectCorrectionAsOf(input: {
  readonly facts: readonly CorrectionFact[];
  readonly asOfMs: number;
  readonly clock: "accepted" | "recorded";
  /** Facts retracted as of this projection (still validated in the graph). */
  readonly hiddenIds?: ReadonlySet<string>;
}): CorrectionSelection {
  if (!Number.isSafeInteger(input.asOfMs) || input.facts.length > MAX_FACTS) {
    return { status: "unknown", reason: "invalid_graph" };
  }
  const all = new Map<string, CorrectionFact>();
  let revisionId: string | undefined;
  let basis: string | undefined;
  for (const fact of input.facts) {
    if (
      fact.id.length === 0 || fact.revisionId.length === 0 || fact.basis.length === 0 ||
      !Number.isSafeInteger(fact.recordedAtMs) || !Number.isSafeInteger(fact.acceptedAtMs) ||
      fact.recordedAtMs < 0 || fact.acceptedAtMs < 0 ||
      all.has(fact.id) ||
      (revisionId !== undefined && fact.revisionId !== revisionId) ||
      (basis !== undefined && fact.basis !== basis)
    ) return { status: "unknown", reason: "invalid_graph" };
    revisionId = fact.revisionId;
    basis = fact.basis;
    all.set(fact.id, fact);
  }
  for (const fact of input.facts) {
    if (fact.supersedesId === undefined) continue;
    const previous = all.get(fact.supersedesId);
    if (
      previous === undefined || previous.id === fact.id ||
      fact.recordedAtMs < previous.recordedAtMs ||
      fact.acceptedAtMs < previous.acceptedAtMs
    ) return { status: "unknown", reason: "invalid_graph" };
  }
  // Color each parent chain once. This also detects cycles with equal
  // timestamps without recursion or dependence on input ordering.
  const complete = new Set<string>();
  for (const fact of input.facts) {
    let current: CorrectionFact | undefined = fact;
    const path = new Set<string>();
    while (current !== undefined && !complete.has(current.id)) {
      if (path.has(current.id)) return { status: "unknown", reason: "invalid_graph" };
      path.add(current.id);
      current = current.supersedesId === undefined ? undefined : all.get(current.supersedesId);
    }
    for (const id of path) complete.add(id);
  }
  const timeVisible = input.facts.filter((fact) =>
    (input.clock === "accepted" ? fact.acceptedAtMs : fact.recordedAtMs) <= input.asOfMs,
  );
  // Supersession is historical: a retracted head still supersedes its
  // predecessor, so retracting it yields no active fact, not an older price.
  const visible = timeVisible.filter((fact) => !(input.hiddenIds?.has(fact.id) ?? false));
  if (visible.length === 0) return { status: "unknown", reason: "no_fact" };
  const superseded = new Set(timeVisible.flatMap((fact) =>
    fact.supersedesId === undefined ? [] : [fact.supersedesId],
  ));
  const heads = visible.filter((fact) => !superseded.has(fact.id));
  if (heads.length === 0) return { status: "unknown", reason: "no_fact" };
  if (heads.length !== 1) return { status: "unknown", reason: "conflict" };
  return { status: "selected", fact: heads[0] as CorrectionFact };
}
