// Shared Go usage key resolution (extracted from the CLI; plugin
// design §6.3). Semantics unchanged: configured env name first
// (double-T spelling normalised to the canonical name, never read
// as-is), else the local OpenCode credential store — and the store
// token only ever goes to the default official endpoint. Returns
// the key for in-memory use plus identity metadata for the plugin
// cache (§5.2 rule 0); the secret value is never part of identity,
// status output, or logs.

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
  const endpointUrl = sanitizeRecordedUrl(input.config?.goUrl ?? DEFAULT_GO_USAGE_URL);
  const configuredKeyEnv = input.config?.apiKeyEnv ?? "MODELTALLY_GO_API_KEY";
  // The double-T spelling is never read, even if named explicitly.
  const apiKeyEnv =
    configuredKeyEnv === "MODELTTALLY_GO_API_KEY"
      ? "MODELTALLY_GO_API_KEY"
      : configuredKeyEnv;
  const envKey = input.env[apiKeyEnv];
  if (envKey !== undefined && envKey !== "") {
    return {
      apiKey: envKey,
      identity: { endpointUrl, keySource: `env:${apiKeyEnv}` },
    };
  }
  // The credential-store token is scoped to the default official
  // endpoint (unset goUrl or the literal default URL): a custom
  // goUrl requires an explicitly configured key env, never the
  // auto-read store token.
  if (
    (input.config?.goUrl === undefined || input.config.goUrl === DEFAULT_GO_USAGE_URL) &&
    input.sourceDbPath !== undefined
  ) {
    const credential = readOpencodeGoCredential(input.sourceDbPath);
    if (credential !== undefined) {
      return {
        apiKey: credential.token,
        identity: {
          endpointUrl,
          keySource: "credential-store",
          sourceDbPath: input.sourceDbPath,
          credentialLabel: credential.label,
        },
      };
    }
  }
  return { identity: { endpointUrl, keySource: "none" } };
}
