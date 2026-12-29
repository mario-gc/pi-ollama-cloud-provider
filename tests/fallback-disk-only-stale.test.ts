/**
 * Fallback tests — disk-only models.dev read with a stale disk cache.
 *
 * Stale (8-day) models-dev.json with allowNetwork: false and default
 * allowBackgroundRefresh (true) must return the stale models with zero fetch
 * calls and no background refresh started.
 *
 * node --test runs each file in its own process, so module-level state in
 * fallback.ts starts clean.
 *
 * Run with: npm test (bare `node --test`)
 */

import { describe, it, beforeEach, afterEach, mock } from "node:test";
import assert from "node:assert";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { getModelsDevData, abortModelsDevRefresh } from "../extensions/ollama-cloud/fallback.ts";
import type { ModelsDevModelData } from "../extensions/ollama-cloud/fallback.ts";

const STALE_MODELS: Record<string, ModelsDevModelData> = {
  "stale-disk-model": {
    name: "Stale Disk Model",
    reasoning: false,
    limit: { context: 128_000, output: 32_768 },
    modalities: { input: ["text"] },
  },
};

function cacheDir(): string {
  return join(process.env.PI_CODING_AGENT_DIR!, "cache", "ollama-cloud");
}

function modelsDevFile(): string {
  return join(cacheDir(), "models-dev.json");
}

function seedModelsDevCache(timestamp: number, models: Record<string, unknown>) {
  mkdirSync(cacheDir(), { recursive: true });
  writeFileSync(modelsDevFile(), JSON.stringify({ timestamp, models }, null, 2));
}

async function flushTicks(): Promise<void> {
  for (let i = 0; i < 6; i++) await new Promise((r) => setImmediate(r));
}

let tempDir: string;
let savedAgentDir: string | undefined;
let savedOffline: string | undefined;

beforeEach(() => {
  tempDir = mkdtempSync(join(tmpdir(), "ollama-fallback-disk-only-stale-"));
  savedAgentDir = process.env.PI_CODING_AGENT_DIR;
  savedOffline = process.env.PI_OFFLINE;
  process.env.PI_CODING_AGENT_DIR = tempDir;
  delete process.env.PI_OFFLINE;
});

afterEach(async () => {
  abortModelsDevRefresh();
  await flushTicks();
  mock.restoreAll();
  if (savedAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
  else process.env.PI_CODING_AGENT_DIR = savedAgentDir;
  if (savedOffline === undefined) delete process.env.PI_OFFLINE;
  else process.env.PI_OFFLINE = savedOffline;
  rmSync(tempDir, { recursive: true, force: true });
});

describe("getModelsDevData — disk-only read with stale cache", () => {
  it("returns stale disk models and starts no background refresh even with allowBackgroundRefresh default true", async () => {
    const staleTimestamp = Date.now() - 8 * 24 * 3600 * 1000;
    seedModelsDevCache(staleTimestamp, STALE_MODELS);
    const seededRaw = readFileSync(modelsDevFile(), "utf-8");

    const fetchMock = mock.method(globalThis, "fetch", () => {
      throw new Error("fetch must not be called");
    });

    const data = await getModelsDevData({ allowNetwork: false });
    await flushTicks();

    assert.strictEqual(data.get("stale-disk-model")?.name, "Stale Disk Model");
    assert.strictEqual(fetchMock.mock.calls.length, 0);
    assert.strictEqual(readFileSync(modelsDevFile(), "utf-8"), seededRaw);

    fetchMock.mock.restore();
  });
});
