// Per-billing-provider pricing policy registry (minimal, versioned).
// Rules that are confirmed only for Go (reasoning at output rate,
// context-tier definition, peak multipliers) must not silently become
// global facts for every provider: unconfirmed rules produce labelled
// assumptions or unknown, especially in quota-share views.

import type { CatalogSourceKind } from "./catalog.js";

export type PolicyStatus = "confirmed" | "assumed" | "unconfirmed";

export interface ProviderPricingPolicy {
  readonly providerId: string;
  readonly sourceKind: CatalogSourceKind;
  readonly normVersion: string;
  readonly reasoningUsesOutputRate: boolean;
  readonly reasoningStatus: PolicyStatus;
  /** Context size for tier selection: runtime definition key. */
  readonly contextTierDefinition: "input+cache_read+cache_write";
  readonly peakAppliesToListUsd: boolean;
  readonly peakAppliesToAllowance: PolicyStatus;
  readonly status: PolicyStatus;
}

export const DEFAULT_POLICY: ProviderPricingPolicy = {
  providerId: "*",
  sourceKind: "modelsdev",
  normVersion: "go-tokens-v1",
  // Major BYOK providers (Anthropic/OpenAI/Google) bill reasoning /
  // thinking tokens as output tokens. Assumed globally for
  // models.dev-sourced providers, not per-provider confirmed: the
  // assumption is labelled here and quota share never applies (no
  // denominators outside Go), so list-USD impact is bounded.
  reasoningUsesOutputRate: true,
  reasoningStatus: "assumed",
  contextTierDefinition: "input+cache_read+cache_write",
  peakAppliesToListUsd: false,
  peakAppliesToAllowance: "unconfirmed",
  status: "assumed",
};

const BYOK_REASONING_CONFIRMED: Omit<ProviderPricingPolicy, "providerId"> = {
  // Official provider documentation: reasoning/thinking tokens are
  // billed as output tokens at the model's output rate — Anthropic
  // (platform.claude.com/docs/en/build-with-claude/thinking: "the
  // tokens Claude spends reasoning are billed as output tokens"),
  // OpenAI (developers.openai.com/api/docs/guides/reasoning:
  // reasoning tokens "are billed as output tokens"; included in
  // usage.output_tokens), Google (ai.google.dev/gemini-api/docs/pricing:
  // "Output price (including thinking tokens)").
  sourceKind: "modelsdev",
  normVersion: "go-tokens-v1",
  reasoningUsesOutputRate: true,
  reasoningStatus: "confirmed",
  contextTierDefinition: "input+cache_read+cache_write",
  peakAppliesToListUsd: false,
  peakAppliesToAllowance: "unconfirmed",
  status: "assumed",
};

const POLICIES: Readonly<Record<string, ProviderPricingPolicy>> = {
  anthropic: { ...BYOK_REASONING_CONFIRMED, providerId: "anthropic" },
  openai: { ...BYOK_REASONING_CONFIRMED, providerId: "openai" },
  google: { ...BYOK_REASONING_CONFIRMED, providerId: "google" },
  "opencode-go": {
    providerId: "opencode-go",
    sourceKind: "go",
    normVersion: "go-tokens-v1",
    reasoningUsesOutputRate: true,
    reasoningStatus: "confirmed",
    contextTierDefinition: "input+cache_read+cache_write",
    peakAppliesToListUsd: true,
    peakAppliesToAllowance: "assumed",
    status: "confirmed",
  },
  opencode: {
    providerId: "opencode",
    sourceKind: "zen",
    normVersion: "go-tokens-v1",
    reasoningUsesOutputRate: true,
    reasoningStatus: "assumed",
    contextTierDefinition: "input+cache_read+cache_write",
    peakAppliesToListUsd: true,
    peakAppliesToAllowance: "unconfirmed",
    status: "assumed",
  },
};

export function policyForProvider(providerId: string): ProviderPricingPolicy {
  return POLICIES[providerId] ?? {
    ...DEFAULT_POLICY,
    providerId,
    sourceKind: "modelsdev",
  };
}

/** Catalog source that is authoritative for a billing provider. */
export function sourceKindForProvider(providerId: string): CatalogSourceKind {
  return policyForProvider(providerId).sourceKind;
}
