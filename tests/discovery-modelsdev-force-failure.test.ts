/**
 * Discovery tests — forced models.dev refresh failure path.
 *
 * Seeds both cache files with existing data. Mock fetch to reject. A forced
 * models.dev discovery must return the refresh error, must not call
 * registerProvider, and must leave both cache files byte-for-byte unchanged.
 *
 * node --test runs each file in its own process, so the module-level cache in
 * fallback.ts starts empty and the disk seed is actually read.
 *
 * Run with: npm test (bare `node --test`)
 */

import { describe, it, beforeEach, afterEach, mock } from "node:test";
import assert from "node:assert";
import { mkdtempSync, rmSync, mkdirSync, writeFileSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { discoverModels } from "../extensions/ollama-cloud/discovery.ts";
import { writeCache } from "../extensions/ollama-cloud/cache.ts";
import type { CacheEntry } from "../extensions/ollama-cloud/cache.ts";
import type { ModelsDevModelData } from "../extensions/ollama-cloud/fallback.ts";

const EXISTING_MODELS: Record<string, ModelsDevModelData> = {
  "existing-model": {
    name: "Existing Model",
    reasoning: true,
    limit: { context: 200_000, output: 65_536 },
    modalities: { input: ["text"] },
  },
};

function createMockPi() {
  const calls: Array<{ name: string; config: Record<string, unknown> }> = [];
  const pi = {
    registerProvider(name: string, config: Record<string, unknown>) {
      calls.push({ name, config });
    },
  };
  return { pi, calls };
}

function seedModelsDevCache(timestamp: number, models: Record<string, unknown>) {
  const dir = join(process.env.PI_CODING_AGENT_DIR!, "cache", "ollama-cloud");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "models-dev.json"), JSON.stringify({ timestamp, models }, null, 2));
}

let tempDir: string;
let savedAgentDir: string | undefined;
let savedOffline: string | undefined;

beforeEach(() => {
  tempDir = mkdtempSync(join(tmpdir(), "ollama-disc-modelsdev-force-failure-"));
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

describe("discoverModels — forced models.dev refresh fails", () => {
  it("returns an error, does not register, and leaves both cache files unchanged", async () => {
    seedModelsDevCache(Date.now(), EXISTING_MODELS);

    const entries: CacheEntry[] = [
      { id: "existing-cached-model", show: null, source: "modelsdev" },
    ];
    writeCache({ timestamp: Date.now(), models: entries });

    const cacheDir = join(tempDir, "cache", "ollama-cloud");
    const modelsDevFile = join(cacheDir, "models-dev.json");
    const modelsFile = join(cacheDir, "models.json");
    const modelsDevRaw = readFileSync(modelsDevFile, "utf-8");
    const modelsRaw = readFileSync(modelsFile, "utf-8");

    const fetchMock = mock.method(globalThis, "fetch", async () => {
      throw new Error("network down");
    });

    const { pi, calls } = createMockPi();
    const result = await discoverModels(pi as any, { force: true, mode: "modelsdev" });

    assert.strictEqual(result.error, "models.dev refresh failed");
    assert.strictEqual(result.count, 0);
    assert.strictEqual(result.sources.ollama, 0);
    assert.strictEqual(result.sources.modelsdev, 0);
    assert.strictEqual(result.sources.inference, 0);
    assert.strictEqual(calls.length, 0, "registerProvider must not be called on refresh failure");
    assert.strictEqual(readFileSync(modelsDevFile, "utf-8"), modelsDevRaw, "models-dev cache must be unchanged");
    assert.strictEqual(readFileSync(modelsFile, "utf-8"), modelsRaw, "models cache must be unchanged");

    fetchMock.mock.restore();
  });
});
