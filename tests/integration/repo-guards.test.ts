import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, test } from "node:test";

function gitCheckIgnoreIgnored(path: string): boolean {
  try {
    execFileSync("git", ["check-ignore", "-q", "--", path], { cwd: process.cwd() });
    return true;
  } catch {
    return false;
  }
}

describe("repository guards", () => {
  test("tokens.ts and fixtures are not gitignored", () => {
    assert.equal(gitCheckIgnoreIgnored("src/domain/tokens.ts"), false);
    assert.equal(gitCheckIgnoreIgnored("tests/fixtures/catalog-go-truncated.json"), false);
    assert.equal(gitCheckIgnoreIgnored("tests/unit/token-shape-go.test.ts"), false);
  });

  test("committed fixtures contain no home paths or usernames (PII scan)", () => {
    const fixturesDir = join(process.cwd(), "tests", "fixtures");
    const patterns = [/[A-Za-z]:\\Users\\/i, /\/home\/[^/\s]+\//i, /denya/i];
    for (const name of readdirSync(fixturesDir)) {
      const text = readFileSync(join(fixturesDir, name), "utf8");
      for (const pattern of patterns) {
        assert.equal(pattern.test(text), false, `${name} matches ${pattern}`);
      }
    }
  });
});
