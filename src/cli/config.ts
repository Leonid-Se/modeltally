// Optional user configuration file (JSONC). CLI flags and env vars
// take precedence; the file only fills gaps. Secrets never belong
// in this file (the Go API key resolves from env or the local
// OpenCode credential store, never from config).
import { existsSync, readFileSync } from "node:fs";
import {
  validatePrivacyPolicyConfig,
  type PrivacyPolicyConfig,
} from "../core/privacy.js";

export interface ModeltallyConfig {
  readonly paths?: {
    readonly opencodeDb?: string | null;
    readonly sidecarDb?: string | null;
  };
  readonly catalogs?: {
    readonly go?: string;
    readonly zen?: string;
    readonly modelsdev?: string;
    readonly maxAgeHours?: number;
  };
  readonly usage?: {
    readonly goUrl?: string;
    readonly apiKeyEnv?: string;
  };
  readonly ingest?: {
    readonly chunkSize?: number;
    readonly tailRecheck?: number;
  };
  readonly providerAliases?: Readonly<Record<string, string>>;
  /** Privacy eligibility policy for recommend (per-group levels). */
  readonly privacy?: PrivacyPolicyConfig;
}

/** Strips // and /* *\/ comments outside string literals. */
function stripJsoncComments(text: string): string {
  let out = "";
  let inString = false;
  let escaped = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i] as string;
    if (inString) {
      out += ch;
      if (escaped) escaped = false;
      else if (ch === "\\") escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') {
      inString = true;
      out += ch;
      continue;
    }
    if (ch === "/" && text[i + 1] === "/") {
      while (i < text.length && text[i] !== "\n") i++;
      out += "\n";
      continue;
    }
    if (ch === "/" && text[i + 1] === "*") {
      i += 2;
      while (i < text.length && !(text[i] === "*" && text[i + 1] === "/")) i++;
      i++;
      continue;
    }
    out += ch;
  }
  return out;
}

export function parseConfigText(text: string): ModeltallyConfig {
  return JSON.parse(stripJsoncComments(text)) as ModeltallyConfig;
}

export function loadConfig(path: string | undefined): ModeltallyConfig {
  if (path === undefined) return {};
  if (!existsSync(path)) {
    throw new Error(`config: file not found: ${path}`);
  }
  try {
    const parsed = parseConfigText(readFileSync(path, "utf8")) as ModeltallyConfig & { privacy?: unknown };
    if (parsed.privacy !== undefined) {
      const validated = validatePrivacyPolicyConfig(parsed.privacy);
      if ("error" in validated) throw new Error(`config: ${validated.error}`);
      parsed.privacy = validated;
    }
    return parsed;
  } catch (err) {
    throw new Error(
      `config: cannot parse ${path}: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
}
