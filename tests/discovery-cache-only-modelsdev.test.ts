/**
 * Discovery tests — cacheOnly with a stale disk models.dev metadata cache.
 *
 * Registers cached models using disk-only models.dev metadata (maxTokens,
 * thinking levels) with zero fetch calls and without writing either cache.
 * One disk variant per process because module-level modelsDevCache persists.
 *
 * Run with: npm test (bare `node --test`)
 */

import { describe, it, beforeEach, afterEach, mock } from "node:test";
import assert from "node:assert";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { discoverModels } from "../extensions/ollama-cloud/discovery.ts";
import { writeCache, CACHE_TTL_MS } from "../extensions/ollama-cloud/cache.ts";
import { abortModelsDevRefresh } from "../extensions/ollama-cloud/fallback.ts";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

const MODELS_DEV_MODELS = {
  "zz-md-cacheonly": {
    name: "MD CacheOnly",
    reasoning: true,
    reasoning_options: [{ type: "effort", values: ["low", "high"] }],
    limit: { context: 200_000, output: 65_536 },
    modalities: { input: ["text", "image"] },
  },
};

function createMockPi(): {
  pi: ExtensionAPI;
  calls: Array<{ name: string; config: Record<string, unknown> }>;
} {
  const calls: Array<{ name: string; config: Record<string, unknown> }> = [];
  const pi = {
    registerProvider(name: string, config: Record<string, unknown>) {
      calls.push({ name, config });
    },
  };
  return { pi: pi as unknown as ExtensionAPI, calls };
}

function cacheDir(): string {
  return join(process.env.PI_CODING_AGENT_DIR!, "cache", "ollama-cloud");
}

function cacheFile(): string {
  return join(cacheDir(), "models.json");
}

function modelsDevFile(): string {
  return join(cacheDir(), "models-dev.json");
}

async function flushTicks(): Promise<void> {
  for (let i = 0; i < 6; i++) await new Promise((r) => setImmediate(r));
}

let tempDir: string;
let savedAgentDir: string | undefined;
let savedOffline: string | undefined;

beforeEach(() => {
  tempDir = mkdtempSync(join(tmpdir(), "ollama-disc-cache-only-md-"));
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

describe("discoverModels — cacheOnly with disk models.dev metadata", () => {
  it("uses stale disk models.dev metadata with zero fetch calls and no cache writes", async () => {
    mkdirSync(cacheDir(), { recursive: true });
    const staleTimestamp = Date.now() - 8 * 24 * 3600 * 1000;
    writeFileSync(
      modelsDevFile(),
      JSON.stringify({ timestamp: staleTimestamp, models: MODELS_DEV_MODELS }, null, 2),
    );
    const modelsDevBefore = readFileSync(modelsDevFile(), "utf-8");

    writeCache({
      timestamp: Date.now() - 2 * CACHE_TTL_MS,
      models: [{ id: "zz-md-cacheonly", show: null, source: "inference" }],
    });
    const modelsBefore = readFileSync(cacheFile(), "utf-8");

    let fetchCalls = 0;
    mock.method(globalThis, "fetch", () => {
      fetchCalls++;
      return Promise.reject(new Error("fetch must not be called in cacheOnly"));
    });

    const { pi, calls } = createMockPi();
    const result = await discoverModels(pi, { cacheOnly: true, allowBackgroundRefresh: false });
    await flushTicks();

    assert.strictEqual(result.error, undefined);
    assert.strictEqual(result.count, 1);
    assert.deepStrictEqual(result.sources, { ollama: 0, modelsdev: 1, inference: 0 });
    assert.deepStrictEqual(result.modelIds, ["zz-md-cacheonly"]);
    assert.strictEqual(calls.length, 1);

    const models = calls[0].config.models as Array<Record<string, unknown>>;
    assert.strictEqual(models[0].id, "zz-md-cacheonly");
    assert.strictEqual(models[0].contextWindow, 200_000);
    assert.strictEqual(models[0].maxTokens, 65_536);
    assert.strictEqual(models[0].reasoning, true);
    assert.deepStrictEqual(models[0].input, ["text", "image"]);
    assert.deepStrictEqual(models[0].thinkingLevelMap, {
      off: null,
      minimal: null,
      low: "low",
      medium: null,
      high: "high",
      xhigh: null,
      max: null,
    });

    assert.strictEqual(fetchCalls, 0);
    assert.strictEqual(readFileSync(cacheFile(), "utf-8"), modelsBefore);
    assert.strictEqual(readFileSync(modelsDevFile(), "utf-8"), modelsDevBefore);
  });
});
