/**
 * Discovery tests — factory startup with stale models.dev cache and
 * allowBackgroundRefresh: false.
 *
 * Seeds models-dev.json with an expired timestamp and models.json with a
 * fresh cache entry for the same model. discoverModels(pi, { allowBackgroundRefresh: false })
 * must register models from the stale models.dev data, make zero fetch calls,
 * and leave the models-dev.json timestamp unchanged.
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

const STALE_MODELS: Record<string, ModelsDevModelData> = {
  "deepseek-v4-pro": {
    name: "DeepSeek V4 Pro",
    reasoning: true,
    limit: { context: 1_048_576, output: 1_048_576 },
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

function modelsDevCacheFile(): string {
  return join(process.env.PI_CODING_AGENT_DIR!, "cache", "ollama-cloud", "models-dev.json");
}

let tempDir: string;
let savedAgentDir: string | undefined;
let savedOffline: string | undefined;

beforeEach(() => {
  tempDir = mkdtempSync(join(tmpdir(), "ollama-disc-startup-stale-"));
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

describe("discoverModels — startup with stale models.dev cache and allowBackgroundRefresh: false", () => {
  it("serves stale data, registers models, starts no fetch, and leaves disk timestamp unchanged", async () => {
    const staleTimestamp = Date.now() - 8 * 24 * 3600 * 1000; // 8 days — expired
    seedModelsDevCache(staleTimestamp, STALE_MODELS);
    const seededRaw = readFileSync(modelsDevCacheFile(), "utf-8");

    const entries: CacheEntry[] = [
      { id: "deepseek-v4-pro", show: null, source: "modelsdev" },
    ];
    writeCache({ timestamp: Date.now(), models: entries });

    const fetchMock = mock.method(globalThis, "fetch", async () => {
      throw new Error("fetch must not be called during factory startup");
    });

    const { pi, calls } = createMockPi();
    const result = await discoverModels(pi as any, { allowBackgroundRefresh: false });

    await new Promise((r) => setImmediate(r));

    assert.strictEqual(result.error, undefined);
    assert.strictEqual(result.count, 1);
    assert.strictEqual(result.sources.modelsdev, 1);
    assert.strictEqual(calls.length, 1, "provider registered once");
    assert.strictEqual(fetchMock.mock.calls.length, 0, "no background fetch started");

    const models = calls[0].config.models as Array<{
      id: string;
      contextWindow: number;
      maxTokens: number;
      reasoning: boolean;
    }>;
    assert.strictEqual(models.length, 1);
    assert.strictEqual(models[0].id, "deepseek-v4-pro");
    assert.strictEqual(models[0].contextWindow, 1_048_576, "registered model uses stale models.dev data");
    assert.strictEqual(models[0].maxTokens, 1_048_576, "maxTokens comes from stale models.dev data");
    assert.strictEqual(models[0].reasoning, true);

    const afterRaw = readFileSync(modelsDevCacheFile(), "utf-8");
    assert.strictEqual(afterRaw, seededRaw, "models-dev.json unchanged during startup");
    const raw = JSON.parse(afterRaw) as { timestamp: number; models: Record<string, unknown> };
    assert.strictEqual(raw.timestamp, staleTimestamp);
    assert.deepStrictEqual(raw.models, STALE_MODELS);

    fetchMock.mock.restore();
  });
});
