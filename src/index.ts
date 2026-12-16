// Public API of the core: domain types and pure use-case logic.
// Adapters (OpenCode DB reader, catalog/usage fetchers, sidecar
// SQLite, CLI) depend on this surface, never the reverse.

export * from "./domain/index.js";
export * from "./core/ports.js";
export * from "./core/catalog.js";
export * from "./core/pricing.js";
export * from "./core/pricing-run.js";
export * from "./core/token-shape-go.js";
export * from "./core/ingest.js";
export * from "./core/reconcile.js";
export * from "./core/plan.js";
export * from "./core/export.js";
export * from "./core/signals.js";
export * from "./core/recommend.js";
export * from "./core/privacy.js";
export * from "./core/quota-gate.js";
export * from "./core/quota-indicator.js";
