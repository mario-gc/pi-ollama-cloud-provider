/**
 * Fallback tests — disk-only models.dev read with a fresh disk cache.
 *
 * The first disk-only call reads the fresh models-dev.json cache. The second
 * call (after deleting the file) proves the in-memory cache path is returned
 * first, with zero fetch calls throughout.
 *
 * node --test runs each file in its own process, so module-level state in
 * fallback.ts starts clean.
 *
 * Run with: npm test (bare `node --test`)
 */

import { describe, it, beforeEach, afterEach, mock } from "node:test";
import assert from "node:assert";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { getModelsDevData, abortModelsDevRefresh } from "../extensions/ollama-cloud/fallback.ts";
import type { ModelsDevModelData } from "../extensions/ollama-cloud/fallback.ts";

const SEEDED_MODELS: Record<string, ModelsDevModelData> = {
  "fresh-disk-model": {
    name: "Fresh Disk Model",
    reasoning: true,
    limit: { context: 200_000, output: 65_536 },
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
  tempDir = mkdtempSync(join(tmpdir(), "ollama-fallback-disk-only-fresh-"));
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

describe("getModelsDevData — disk-only read with fresh cache", () => {
  it("returns fresh disk models then in-memory models after the file is deleted, with zero fetches", async () => {
    seedModelsDevCache(Date.now(), SEEDED_MODELS);
    const fetchMock = mock.method(globalThis, "fetch", () => {
      throw new Error("fetch must not be called");
    });

    const first = await getModelsDevData({ allowBackgroundRefresh: false, allowNetwork: false });
    assert.strictEqual(first.get("fresh-disk-model")?.name, "Fresh Disk Model");

    rmSync(modelsDevFile());

    const second = await getModelsDevData({ allowBackgroundRefresh: false, allowNetwork: false });
    assert.strictEqual(second.get("fresh-disk-model")?.name, "Fresh Disk Model");

    await flushTicks();
    assert.strictEqual(fetchMock.mock.calls.length, 0);

    fetchMock.mock.restore();
  });
});
