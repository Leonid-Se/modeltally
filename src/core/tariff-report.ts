// Dated-tariff report composition: boundary resolution, projection
// selection and one user-facing date + provenance label. Internal
// evidence stays in the structured fields for audit; the label never
// shows an "uncertain period" UI.

import {
  isNewTariffEffective,
  resolveTariffBoundary,
  type BoundaryInputs,
  type BoundaryResult,
} from "./tariff-boundary.js";
import {
  selectProjectionAsOf,
  type ProjectionFact,
  type ProjectionResult,
} from "./tariff-projection.js";

export interface TariffReportInput {
  readonly revisionId: string;
  readonly asOfMs: number;
  readonly clock: "accepted" | "recorded";
  readonly facts: readonly ProjectionFact[];
  readonly boundary: BoundaryInputs;
  readonly usage: "positive" | "none" | "unknown";
  /** Call time to test against the boundary rule T >= max(L, X). */
  readonly callTimeMs?: number;
}

export interface TariffReport {
  readonly boundary: BoundaryResult;
  readonly projection: ProjectionResult;
  /** One date and a short provenance label; absent when no boundary. */
  readonly label?: { readonly date: string; readonly provenance: string; readonly precision?: "date" };
  /** Present when callTimeMs was given and the boundary resolved. */
  readonly newTariffApplies?: boolean;
}

const PROVENANCE: Record<string, string> = {
  official: "official",
  event: "event",
  launch: "launch",
  midpoint: "estimate",
};

function utcDate(ms: number): string {
  const d = new Date(ms);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}`;
}

export function buildTariffReport(input: TariffReportInput): TariffReport {
  const boundary = resolveTariffBoundary(input.boundary);
  const projection = selectProjectionAsOf({
    revisionId: input.revisionId,
    facts: input.facts,
    asOfMs: input.asOfMs,
    clock: input.clock,
    usage: input.usage,
  });
  const label =
    boundary.status === "resolved"
      ? { date: "date" in boundary ? boundary.date : utcDate(boundary.atMs), provenance: PROVENANCE[boundary.method] ?? boundary.method,
          ...("date" in boundary ? { precision: "date" as const } : {}) }
      : undefined;
  let newTariffApplies: boolean | undefined;
  if (input.callTimeMs !== undefined && boundary.status === "resolved") {
    const launch = input.boundary.launch;
    const launchMs = launch?.covered && launch.refreshConfirmed ? launch.atMs : 0;
    if ("date" in boundary) {
      const dateStart = Date.parse(`${boundary.date}T00:00:00Z`);
      if (input.callTimeMs < launchMs || input.callTimeMs < dateStart - 14 * 3_600_000) newTariffApplies = false;
      else if (input.callTimeMs >= dateStart + 36 * 3_600_000) newTariffApplies = true;
      // The claimed day and possible civil timezone remain unknown.
    } else {
      newTariffApplies = isNewTariffEffective(input.callTimeMs, launchMs, boundary.atMs);
    }
  }
  return {
    boundary,
    projection,
    ...(label !== undefined ? { label } : {}),
    ...(newTariffApplies !== undefined ? { newTariffApplies } : {}),
  };
}
