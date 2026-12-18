import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, test } from "node:test";

import { loadConfig } from "../../src/cli/config.js";

function configFile(body: string): string {
  const dir = mkdtempSync(join(tmpdir(), "modeltally-config-"));
  const path = join(dir, "config.jsonc");
  writeFileSync(path, body);
  return path;
}

describe("retention config validation", () => {
  test("accepts the documented retention keys and keeps them", () => {
    const config = loadConfig(configFile(`{
      // owner-tunable retention
      "retention": {
        "payloadMaxBytes": 1024,
        "payloadTtlDays": 7,
        "payloadBudgetBytes": 0,
        "rawDataDays": 0
      }
    }`));
    assert.deepEqual(config.retention, {
      payloadMaxBytes: 1024,
      payloadTtlDays: 7,
      payloadBudgetBytes: 0,
      rawDataDays: 0,
    });
  });

  test("rejects unknown keys, negatives and zero where a positive limit is required", () => {
    assert.throws(() => loadConfig(configFile('{"retention":{"payloadMaxBytes":0}}')),
      /positive safe integer/);
    assert.throws(() => loadConfig(configFile('{"retention":{"payloadTtlDays":-1}}')),
      /positive safe integer/);
    assert.throws(() => loadConfig(configFile('{"retention":{"payloadBudgetBytes":-1}}')),
      /non-negative safe integer/);
    assert.throws(() => loadConfig(configFile('{"retention":{"other":1}}')),
      /unknown key other/);
    assert.throws(() => loadConfig(configFile('{"retention":[]}')), /must be an object/);
  });
});
