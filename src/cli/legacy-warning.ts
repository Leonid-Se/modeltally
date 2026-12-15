import { existsSync } from "node:fs";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";

/** Report an abandoned old default without opening it for writing or migrating it. */
export function legacySidecarWarning(cwd: string, sidecarPath: string): string | undefined {
  const legacy = join(cwd, ".data", "modeltally.db");
  const normalized = (path: string) => {
    const absolute = resolve(path);
    return process.platform === "win32" ? absolute.toLowerCase() : absolute;
  };
  if (normalized(legacy) === normalized(sidecarPath) || !existsSync(legacy)) return undefined;
  let db: DatabaseSync | undefined;
  try {
    db = new DatabaseSync(legacy, { readOnly: true });
    const row = db.prepare("SELECT COUNT(*) AS count FROM src_message_revision").get();
    const count = Number(row?.["count"]);
    return count > 0 ? `Legacy sidecar ${legacy} contains ${count} revisions; it is not the selected sidecar.` : undefined;
  } catch {
    return `Legacy sidecar ${legacy} could not be inspected read-only; it is not the selected sidecar.`;
  } finally {
    db?.close();
  }
}
