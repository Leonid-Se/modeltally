// The ONLY sidecar surface the OpenCode plugin may import: a narrow
// observer write runtime and a read-only recommendation input. Neither
// exposes the database handle or the full store port; the plugin never
// imports sidecar.ts directly (enforced by the observer boundary guard).
export { openObserverRuntime } from "./observer-runtime.js";
export { readRecommendationInputs } from "./recommend-read.js";
export type { ObserverRuntime } from "../../core/observer-runtime.js";
