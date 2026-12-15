// Per-billing-provider pricing policy registry (minimal, versioned).
// Rules that are confirmed only for Go (reasoning at output rate,
// context-tier definition, peak multipliers) must not silently become
// global facts for every provider: unconfirmed rules produce labelled
// assumptions or unknown, especially in quota-share views.

import type { CatalogSourceKind } from "./catalog.js";

export type PolicyStatus = "confirmed" | "assumed" | "unconfirmed";

export interface ProviderPricingPolicy {
  readonly providerId: string;
  /** Catalog provider key this billing provider resolves against. */
  readonly catalogProviderId: string;
  readonly sourceKind: CatalogSourceKind;
  readonly reasoningUsesOutputRate: boolean;
  readonly reasoningStatus: PolicyStatus;
  /** Context size for tier selection: runtime definition key. */
  readonly contextTierDefinition: string;
  readonly peakAppliesToListUsd: boolean;
}

/**
 * Policy semantics version, embedded in PRICE_ALGO_VERSION. Any
 * change to reasoning/tier/peak/source-pinning semantics MUST bump
 * this so old cost rows are not silently reused under new rules.
 */
export const POLICY_VERSION = "policy2";

export const DEFAULT_POLICY: ProviderPricingPolicy = {
  providerId: "*",
  catalogProviderId: "*",
  sourceKind: "modelsdev",
  // Major BYOK providers (Anthropic/OpenAI/Google) bill reasoning /
  // thinking tokens as output tokens. Assumed globally for
  // models.dev-sourced providers, not per-provider confirmed: the
  // assumption is labelled here and quota share never applies (no
  // denominators outside Go), so list-USD impact is bounded.
  reasoningUsesOutputRate: true,
  reasoningStatus: "assumed",
  contextTierDefinition: "input+cache_read+cache_write",
  peakAppliesToListUsd: false,
};

const BYOK_REASONING_CONFIRMED: Omit<ProviderPricingPolicy, "providerId" | "catalogProviderId"> = {
  // Official provider documentation: reasoning/thinking tokens are
  // billed as output tokens at the model's output rate — Anthropic
  // (platform.claude.com/docs/en/build-with-claude/thinking: "the
  // tokens Claude spends reasoning are billed as output tokens"),
  // OpenAI (developers.openai.com/api/docs/guides/reasoning:
  // reasoning tokens "are billed as output tokens"; included in
  // usage.output_tokens), Google (ai.google.dev/gemini-api/docs/pricing:
  // "Output price (including thinking tokens)").
  sourceKind: "modelsdev",
  reasoningUsesOutputRate: true,
  reasoningStatus: "confirmed",
  contextTierDefinition: "input+cache_read+cache_write",
  peakAppliesToListUsd: false,
};

/**
 * Explicit OpenCode providerID -> catalog provider key aliases.
 * Empty by default (identity mapping): an alias is added only with
 * proof the target catalog is the same billing source (e.g. a
 * custom endpoint fronting the same provider). Fuzzy/prefix
 * matching is deliberately rejected — a wrong guess silently
 * prices with another provider's rates.
 */
export const CATALOG_PROVIDER_ALIASES: Record<string, string> = {};

export function catalogProviderIdFor(providerId: string): string {
  return CATALOG_PROVIDER_ALIASES[providerId] ?? providerId;
}

const POLICIES: Readonly<Record<string, ProviderPricingPolicy>> = {
  anthropic: {
    ...BYOK_REASONING_CONFIRMED,
    providerId: "anthropic",
    catalogProviderId: "anthropic",
  },
  openai: {
    ...BYOK_REASONING_CONFIRMED,
    providerId: "openai",
    catalogProviderId: "openai",
  },
  google: {
    ...BYOK_REASONING_CONFIRMED,
    providerId: "google",
    catalogProviderId: "google",
  },
  "opencode-go": {
    providerId: "opencode-go",
    catalogProviderId: "opencode-go",
    sourceKind: "go",
      reasoningUsesOutputRate: true,
    reasoningStatus: "confirmed",
    contextTierDefinition: "input+cache_read+cache_write",
    peakAppliesToListUsd: true,
  },
  opencode: {
    providerId: "opencode",
    catalogProviderId: "opencode",
    sourceKind: "zen",
      reasoningUsesOutputRate: true,
    reasoningStatus: "assumed",
    contextTierDefinition: "input+cache_read+cache_write",
    peakAppliesToListUsd: true,
  },
};

export function policyForProvider(providerId: string): ProviderPricingPolicy {
  const canonical = catalogProviderIdFor(providerId);
  const aliased = POLICIES[canonical];
  if (aliased !== undefined) {
    // A custom endpoint aliased to a known billing provider inherits
    // its source pinning and rules (but keeps its own provider id).
    return canonical === providerId ? aliased : { ...aliased, providerId };
  }
  return {
    ...DEFAULT_POLICY,
    providerId,
    catalogProviderId: canonical,
    sourceKind: "modelsdev",
  };
}

/** Catalog source that is authoritative for a billing provider. */
export function sourceKindForProvider(providerId: string): CatalogSourceKind {
  return policyForProvider(providerId).sourceKind;
}
