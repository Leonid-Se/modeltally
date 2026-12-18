// Shared Go usage key resolution (extracted from the CLI; plugin
// design §6.3). Configured env name first (double-T spelling
// normalised to the canonical name, never read as-is), else the local
// OpenCode credential store. Origin binding (D13, owner decision B):
// the store token only ever goes to the default official endpoint, and
// a custom endpoint gets a key only from an env name explicitly set in
// `usage.apiKeyEnv` next to that URL. Returns the key for in-memory use
// plus identity metadata for the plugin cache (§5.2 rule 0); the secret
// value is never part of identity, status output, or logs.

import { createHash } from "node:crypto";
import { sanitizeRecordedUrl } from "../../core/catalog.js";
import type { CacheIdentity } from "../../core/quota-gate.js";
import { DEFAULT_GO_USAGE_URL } from "./go-usage.js";
import { readOpencodeGoCredential } from "./credential-token.js";

export interface GoUsageKeyResolution {
  readonly apiKey?: string;
  readonly identity: CacheIdentity;
}

export function resolveGoUsageApiKey(input: {
  readonly config?: {
    readonly goUrl?: string;
    readonly apiKeyEnv?: string;
  };
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly sourceDbPath?: string;
}): GoUsageKeyResolution {
  const fullUrl = input.config?.goUrl ?? DEFAULT_GO_USAGE_URL;
  const endpointUrl = sanitizeRecordedUrl(fullUrl);
  // Query can change the tenant/answer while the sanitised identity drops
  // it; a short hash keeps cache identity complete without storing it.
  const endpointFingerprint = createHash("sha256").update(fullUrl).digest("hex").slice(0, 16);
  const customEndpoint =
    input.config?.goUrl !== undefined && input.config.goUrl !== DEFAULT_GO_USAGE_URL;
  const explicitKeyEnv = input.config?.apiKeyEnv;
  const configuredKeyEnv = explicitKeyEnv ?? "MODELTALLY_GO_API_KEY";
  // The double-T spelling is never read, even if named explicitly.
  const apiKeyEnv =
    configuredKeyEnv === "MODELTTALLY_GO_API_KEY"
      ? "MODELTALLY_GO_API_KEY"
      : configuredKeyEnv;
  // A custom origin gets a key only from an env name the owner paired
  // with it explicitly: never the default env, never the store.
  const mayUseEnv = !customEndpoint || explicitKeyEnv !== undefined;
  const envKey = mayUseEnv ? input.env[apiKeyEnv] : undefined;
  if (envKey !== undefined && envKey !== "") {
    return {
      apiKey: envKey,
      identity: { endpointUrl, endpointFingerprint, keySource: `env:${apiKeyEnv}` },
    };
  }
  // The credential-store token is scoped to the default official
  // endpoint (unset goUrl or the literal default URL): a custom
  // goUrl requires an explicitly configured key env, never the
  // auto-read store token.
  if (!customEndpoint && input.sourceDbPath !== undefined) {
    const credential = readOpencodeGoCredential(input.sourceDbPath);
    if (credential !== undefined) {
      return {
        apiKey: credential.token,
        identity: {
          endpointUrl,
          endpointFingerprint,
          keySource: "credential-store",
          sourceDbPath: input.sourceDbPath,
          credentialLabel: credential.label,
        },
      };
    }
  }
  return { identity: { endpointUrl, endpointFingerprint, keySource: "none" } };
}
