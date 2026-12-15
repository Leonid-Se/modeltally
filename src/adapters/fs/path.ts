// Path resolution: one pure candidate builder plus existence picking.
// Priority: explicit ModelTally setting, OPENCODE_DB, XDG data home,
// ~/.local/share, Windows local-app-data candidates. (`opencode db
// path` is consulted by the CLI adapter before falling back here;
// the source database is never created if missing.)

import { join } from "node:path";

export interface DbPathInputs {
  readonly explicit?: string;
  readonly envOpenCodeDb?: string;
  readonly xdgDataHome?: string;
  readonly homeDir: string;
  readonly localAppData?: string;
  readonly appData?: string;
}

export function opencodeDbCandidates(input: DbPathInputs): string[] {
  const out: string[] = [];
  const push = (p: string | undefined) => {
    if (p !== undefined && p !== "" && !out.includes(p)) out.push(p);
  };
  push(input.explicit);
  push(input.envOpenCodeDb);
  if (input.xdgDataHome !== undefined && input.xdgDataHome !== "") {
    push(join(input.xdgDataHome, "opencode", "opencode.db"));
  }
  push(join(input.homeDir, ".local", "share", "opencode", "opencode.db"));
  if (input.localAppData !== undefined && input.localAppData !== "") {
    push(join(input.localAppData, "opencode", "opencode.db"));
  }
  if (input.appData !== undefined && input.appData !== "") {
    push(join(input.appData, "opencode", "opencode.db"));
  }
  return out;
}

export function pickExistingDbPath(
  candidates: readonly string[],
  exists: (path: string) => boolean,
): string | undefined {
  for (const candidate of candidates) {
    if (exists(candidate)) return candidate;
  }
  return undefined;
}

/**
 * ModelTally state directory (XDG mirror, plugin design §5/§6.3):
 * `MODELTALLY_STATE_DIR` overrides the directory itself;
 * `$XDG_STATE_HOME/modeltally` next; default `~/.local/state/modeltally`.
 * Empty env values fall back to the default.
 */
export function resolveStateDir(input: {
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly homeDir: string;
}): string {
  const envStateDirRaw = input.env["MODELTALLY_STATE_DIR"];
  const envStateDir = envStateDirRaw !== undefined && envStateDirRaw !== "" ? envStateDirRaw : undefined;
  if (envStateDir !== undefined) return envStateDir;
  const xdgStateHome = input.env["XDG_STATE_HOME"];
  return xdgStateHome !== undefined && xdgStateHome !== ""
    ? join(xdgStateHome, "modeltally")
    : join(input.homeDir, ".local", "state", "modeltally");
}

export interface ResolverInputs {
  readonly explicitDbPath?: string;
  readonly explicitSidecarPath?: string;
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly homeDir: string;
  readonly cwd: string;
  readonly exists: (path: string) => boolean;
  /** Result of `opencode db path`, when the CLI managed to run it. */
  readonly opencodeCliDbPath?: string;
}

export interface ResolvedPaths {
  readonly sourceDbPath?: string;
  readonly sourceDbCandidates: string[];
  readonly sidecarDbPath: string;
}

export function resolvePaths(input: ResolverInputs): ResolvedPaths {
  // An explicit --db is authoritative: if it does not exist, the
  // source is reported missing instead of silently falling back to
  // a discovered database the user did not ask for.
  const candidates =
    input.explicitDbPath !== undefined && input.explicitDbPath !== ""
      ? [input.explicitDbPath]
      : opencodeDbCandidates({
          ...(input.opencodeCliDbPath !== undefined && input.opencodeCliDbPath !== ""
            ? { explicit: input.opencodeCliDbPath }
            : {}),
          ...(input.env["OPENCODE_DB"] !== undefined ? { envOpenCodeDb: input.env["OPENCODE_DB"] } : {}),
          ...(input.env["XDG_DATA_HOME"] !== undefined ? { xdgDataHome: input.env["XDG_DATA_HOME"] } : {}),
          homeDir: input.homeDir,
          ...(input.env["LOCALAPPDATA"] !== undefined ? { localAppData: input.env["LOCALAPPDATA"] } : {}),
          ...(input.env["APPDATA"] !== undefined ? { appData: input.env["APPDATA"] } : {}),
        });
  const sourceDbPath = pickExistingDbPath(candidates, input.exists);
  const envSidecar = input.env["MODELTALLY_DB"];
  const explicitSidecar = input.explicitSidecarPath || envSidecar;
  // Production default (same layout on every OS, mirroring OpenCode):
  // <dataHome>/modeltally/modeltally.db where dataHome is XDG_DATA_HOME
  // or ~/.local/share. MODELTALLY_DATA_DIR overrides the modeltally
  // directory itself. The repo-local ./.data/modeltally.db is never a
  // silent default.
  const envDataDirRaw = input.env["MODELTALLY_DATA_DIR"];
  const envDataDir = envDataDirRaw !== undefined && envDataDirRaw !== "" ? envDataDirRaw : undefined;
  const xdgDataHome = input.env["XDG_DATA_HOME"];
  const defaultDataDir =
    envDataDir ??
    (xdgDataHome !== undefined && xdgDataHome !== ""
      ? join(xdgDataHome, "modeltally")
      : join(input.homeDir, ".local", "share", "modeltally"));
  const sidecarDbPath =
    explicitSidecar !== undefined && explicitSidecar !== ""
      ? explicitSidecar
      : join(defaultDataDir, "modeltally.db");
  return {
    ...(sourceDbPath !== undefined ? { sourceDbPath } : {}),
    sourceDbCandidates: candidates,
    sidecarDbPath,
  };
}
