/**
 * Fallback tests — forced refresh with no cache and fetch/payload failure.
 *
 * No cache files are seeded. forceRefreshModelsDevData() must return null and
 * must not write models-dev.json when the fetch rejects or returns an invalid
 * payload shape.
 *
 * node --test runs each file in its own process, so the module-level cache in
 * fallback.ts starts empty.
 *
 * Run with: npm test (bare `node --test`)
 */

import { describe, it, beforeEach, afterEach, mock } from "node:test";
import assert from "node:assert";
import { mkdtempSync, rmSync, existsSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { forceRefreshModelsDevData } from "../extensions/ollama-cloud/fallback.ts";

function modelsDevCacheFile(): string {
  return join(process.env.PI_CODING_AGENT_DIR!, "cache", "ollama-cloud", "models-dev.json");
}

let tempDir: string;
let savedAgentDir: string | undefined;
let savedOffline: string | undefined;

beforeEach(() => {
  tempDir = mkdtempSync(join(tmpdir(), "ollama-modelsdev-no-cache-failure-"));
  savedAgentDir = process.env.PI_CODING_AGENT_DIR;
  savedOffline = process.env.PI_OFFLINE;
  process.env.PI_CODING_AGENT_DIR = tempDir;
  delete process.env.PI_OFFLINE;
});

afterEach(() => {
  if (savedAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
  else process.env.PI_CODING_AGENT_DIR = savedAgentDir;
  if (savedOffline === undefined) delete process.env.PI_OFFLINE;
  else process.env.PI_OFFLINE = savedOffline;
  rmSync(tempDir, { recursive: true, force: true });
});

describe("forceRefreshModelsDevData — no cache, failed fetch or invalid payload", () => {
  it("returns null and writes no cache file when fetch rejects", async () => {
    const fetchMock = mock.method(globalThis, "fetch", async () => {
      throw new Error("network down");
    });

    const result = await forceRefreshModelsDevData();

    assert.strictEqual(result, null);
    assert.strictEqual(existsSync(modelsDevCacheFile()), false, "no cache file should be written");

    fetchMock.mock.restore();
  });

  it("returns null and writes no cache file for invalid payload shapes", async () => {
    const invalidPayloads: unknown[] = [
      { "ollama-cloud": { models: {} } },
      { "ollama-cloud": "not-an-object" },
      { "ollama-cloud": { models: { broken: "not-an-object" } } },
      { unrelated: true },
    ];
    let payload: unknown = invalidPayloads[0];

    const fetchMock = mock.method(globalThis, "fetch", async () =>
      new Response(JSON.stringify(payload), { status: 200 }),
    );

    for (const invalid of invalidPayloads) {
      payload = invalid;
      const result = await forceRefreshModelsDevData();
      assert.strictEqual(result, null, `payload should be rejected: ${JSON.stringify(invalid)}`);
      assert.strictEqual(existsSync(modelsDevCacheFile()), false, "no cache file should be written");
    }

    fetchMock.mock.restore();
  });
});
