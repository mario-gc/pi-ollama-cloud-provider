/**
 * Discovery tests — factory startup with a missing model ID and
 * allowBackgroundRefresh: false.
 *
 * Seeds models-dev.json with a timestamp 25 hours old (fresh under the 7-day
 * TTL, older than the 24-hour miss throttle) and models that do not contain
 * "new-model". Seeds models.json with an entry for "new-model".
 * discoverModels(pi, { allowBackgroundRefresh: false }) must make zero fetch
 * calls and still register the model.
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

const OLD_MODELS: Record<string, ModelsDevModelData> = {
  "old-model": {
    name: "Old Model",
    reasoning: false,
    limit: { context: 128_000, output: 32_768 },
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
  tempDir = mkdtempSync(join(tmpdir(), "ollama-disc-startup-missing-"));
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

describe("discoverModels — startup with missing model ID and allowBackgroundRefresh: false", () => {
  it("starts no fetch and registers models", async () => {
    const timestamp = Date.now() - 25 * 3600 * 1000; // 25 hours — misses throttle, fresh TTL
    seedModelsDevCache(timestamp, OLD_MODELS);
    const seededRaw = readFileSync(modelsDevCacheFile(), "utf-8");

    const entries: CacheEntry[] = [
      { id: "new-model", show: null, source: "inference" },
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
    assert.strictEqual(calls.length, 1);
    assert.strictEqual(fetchMock.mock.calls.length, 0, "no miss refresh started during startup");

    const models = calls[0].config.models as Array<{ id: string }>;
    assert.strictEqual(models.length, 1);
    assert.strictEqual(models[0].id, "new-model");

    const afterRaw = readFileSync(modelsDevCacheFile(), "utf-8");
    assert.strictEqual(afterRaw, seededRaw, "models-dev.json unchanged during startup");
    const raw = JSON.parse(afterRaw) as { timestamp: number; models: Record<string, unknown> };
    assert.strictEqual(raw.timestamp, timestamp);
    assert.deepStrictEqual(raw.models, OLD_MODELS);

    fetchMock.mock.restore();
  });
});
