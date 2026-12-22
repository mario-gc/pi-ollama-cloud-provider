/**
 * Fallback tests — session-start trigger with a fresh complete cache.
 *
 * Seeds models-dev.json with a timestamp 25 hours old (fresh under the 7-day
 * TTL, older than the 24-hour miss throttle) containing all requested model
 * IDs. Because the cache is old enough to pass the throttle, the no-fetch
 * result depends on completeness. triggerModelsDevRefreshOnSessionStart()
 * must start no fetch.
 *
 * node --test runs each file in its own process, so the module-level cache in
 * fallback.ts starts empty and the disk seed is actually read.
 *
 * Run with: npm test (bare `node --test`)
 */

import { describe, it, beforeEach, afterEach, mock } from "node:test";
import assert from "node:assert";
import { mkdtempSync, rmSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { triggerModelsDevRefreshOnSessionStart } from "../extensions/ollama-cloud/fallback.ts";
import type { ModelsDevModelData } from "../extensions/ollama-cloud/fallback.ts";

const MODELS: Record<string, ModelsDevModelData> = {
  "old-model": {
    name: "Old Model",
    reasoning: false,
    limit: { context: 128_000, output: 32_768 },
    modalities: { input: ["text"] },
  },
};

function seedModelsDevCache(timestamp: number, models: Record<string, unknown>) {
  const dir = join(process.env.PI_CODING_AGENT_DIR!, "cache", "ollama-cloud");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "models-dev.json"), JSON.stringify({ timestamp, models }, null, 2));
}

let tempDir: string;
let savedAgentDir: string | undefined;
let savedOffline: string | undefined;

beforeEach(() => {
  tempDir = mkdtempSync(join(tmpdir(), "ollama-session-start-complete-"));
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

describe("triggerModelsDevRefreshOnSessionStart — complete cache", () => {
  it("starts no fetch when all model IDs are present", async () => {
    seedModelsDevCache(Date.now() - 25 * 3600 * 1000, MODELS);

    const fetchMock = mock.method(globalThis, "fetch", async () => {
      throw new Error("fetch must not be called for a complete cache");
    });

    triggerModelsDevRefreshOnSessionStart(["old-model"]);

    await new Promise((r) => setImmediate(r));
    await new Promise((r) => setImmediate(r));

    assert.strictEqual(fetchMock.mock.calls.length, 0, "complete cache starts no refresh");

    fetchMock.mock.restore();
  });
});
