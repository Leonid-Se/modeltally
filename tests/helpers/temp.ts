// Temporary directories for tests, removed after this test file's suites
// finish. Tests must never leave modeltally-* folders in the OS temp dir,
// and must never touch a live sidecar or source database.
import { after } from "node:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const created: string[] = [];

after(() => {
  for (const dir of created) {
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
  created.length = 0;
});

/** Create a temp directory that is removed when this test file finishes. */
export function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  created.push(dir);
  return dir;
}
