/**
 * Discovery tests — cacheOnly mode (extension factory path).
 *
 * cacheOnly reads models.json ignoring TTL, loads models.dev data from disk
 * only (allowNetwork: false), registers cached models, and never fetches or
 * writes the cache.
 *
 * node --test runs each file in its own process, so module-level state in
 * fallback.ts/discovery.ts starts clean. No models-dev.json is seeded in this
 * file, so modelsDevCache stays unset across tests.
 *
 * Run with: npm test (bare `node --test`)
 */

import { describe, it, beforeEach, afterEach, mock } from "node:test";
import assert from "node:assert";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { discoverModels, DISCOVERY_ABORTED_ERROR } from "../extensions/ollama-cloud/discovery.ts";
import { writeCache, CACHE_TTL_MS } from "../extensions/ollama-cloud/cache.ts";
import type { CacheEntry } from "../extensions/ollama-cloud/cache.ts";
import { abortModelsDevRefresh } from "../extensions/ollama-cloud/fallback.ts";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

const validShow = {
  details: { family: "test", parameter_size: "7b" },
  model_info: { "test.context_length": 131072 },
  capabilities: ["thinking"],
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
let controllers: AbortController[] = [];

function makeController(): AbortController {
  const ac = new AbortController();
  controllers.push(ac);
  return ac;
}

beforeEach(() => {
  tempDir = mkdtempSync(join(tmpdir(), "ollama-disc-cache-only-"));
  controllers = [];
  savedAgentDir = process.env.PI_CODING_AGENT_DIR;
  savedOffline = process.env.PI_OFFLINE;
  process.env.PI_CODING_AGENT_DIR = tempDir;
  delete process.env.PI_OFFLINE;
});

afterEach(async () => {
  for (const ac of controllers) ac.abort();
  abortModelsDevRefresh();
  await flushTicks();
  mock.restoreAll();
  if (savedAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
  else process.env.PI_CODING_AGENT_DIR = savedAgentDir;
  if (savedOffline === undefined) delete process.env.PI_OFFLINE;
  else process.env.PI_OFFLINE = savedOffline;
  rmSync(tempDir, { recursive: true, force: true });
});

describe("discoverModels — cacheOnly", () => {
  it("registers stale cached entries with modelIds in order, no fetch, and no cache write", async () => {
    const entries: CacheEntry[] = [
      { id: "zz-cache-only-show-1", show: validShow, source: "ollama" },
      { id: "zz-cache-only-fb-2", show: null, source: "inference" },
    ];
    writeCache({ timestamp: Date.now() - 2 * CACHE_TTL_MS, models: entries });
    const beforeRaw = readFileSync(cacheFile(), "utf-8");

    let fetchCalls = 0;
    mock.method(globalThis, "fetch", () => {
      fetchCalls++;
      return Promise.reject(new Error("fetch must not be called in cacheOnly"));
    });

    const { pi, calls } = createMockPi();
    const result = await discoverModels(pi, { cacheOnly: true, allowBackgroundRefresh: false });
    await flushTicks();

    assert.strictEqual(result.error, undefined);
    assert.strictEqual(result.staleFallback, undefined);
    assert.strictEqual(result.count, 2);
    assert.deepStrictEqual(result.sources, { ollama: 1, modelsdev: 0, inference: 1 });
    assert.deepStrictEqual(result.modelIds, ["zz-cache-only-show-1", "zz-cache-only-fb-2"]);
    assert.strictEqual(calls.length, 1);
    assert.deepStrictEqual(
      (calls[0].config.models as Array<{ id: string }>).map((m) => m.id),
      ["zz-cache-only-show-1", "zz-cache-only-fb-2"],
    );
    assert.strictEqual(fetchCalls, 0);
    assert.strictEqual(readFileSync(cacheFile(), "utf-8"), beforeRaw);
    assert.strictEqual(existsSync(modelsDevFile()), false);
  });

  it("registers fresh cached entries without fetch and uses inference fallback fields", async () => {
    const entries: CacheEntry[] = [
      { id: "deepseek-v4-cacheonly", show: null, source: "inference" },
    ];
    writeCache({ timestamp: Date.now(), models: entries });
    const beforeRaw = readFileSync(cacheFile(), "utf-8");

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
    assert.deepStrictEqual(result.sources, { ollama: 0, modelsdev: 0, inference: 1 });
    assert.deepStrictEqual(result.modelIds, ["deepseek-v4-cacheonly"]);
    assert.strictEqual(calls.length, 1);
    const models = calls[0].config.models as Array<Record<string, unknown>>;
    assert.strictEqual(models[0].id, "deepseek-v4-cacheonly");
    assert.strictEqual(models[0].contextWindow, 1_048_576);
    assert.strictEqual(models[0].maxTokens, 65_536);
    assert.strictEqual(models[0].reasoning, true);
    assert.strictEqual(fetchCalls, 0);
    assert.strictEqual(readFileSync(cacheFile(), "utf-8"), beforeRaw);
    assert.strictEqual(existsSync(modelsDevFile()), false);
  });

  it("returns empty result with no registration and no cache write when models.json is absent", async () => {
    let fetchCalls = 0;
    mock.method(globalThis, "fetch", () => {
      fetchCalls++;
      return Promise.reject(new Error("fetch must not be called in cacheOnly"));
    });

    const { pi, calls } = createMockPi();
    const result = await discoverModels(pi, { cacheOnly: true, allowBackgroundRefresh: false });
    await flushTicks();

    assert.strictEqual(result.count, 0);
    assert.deepStrictEqual(result.sources, { ollama: 0, modelsdev: 0, inference: 0 });
    assert.deepStrictEqual(result.modelIds, []);
    assert.strictEqual(result.error, undefined);
    assert.strictEqual(result.staleFallback, undefined);
    assert.strictEqual(calls.length, 0);
    assert.strictEqual(fetchCalls, 0);
    assert.strictEqual(existsSync(cacheFile()), false);
    assert.strictEqual(existsSync(cacheDir()), false);
  });

  it("pre-aborted signal returns DISCOVERY_ABORTED_ERROR with modelIds [] and no registration or fetch", async () => {
    writeCache({
      timestamp: Date.now() - 2 * CACHE_TTL_MS,
      models: [{ id: "zz-preabort-cacheonly", show: validShow, source: "ollama" }],
    });
    const beforeRaw = readFileSync(cacheFile(), "utf-8");
    const ac = makeController();
    ac.abort();

    let fetchCalls = 0;
    mock.method(globalThis, "fetch", () => {
      fetchCalls++;
      return Promise.reject(new Error("fetch must not be called in cacheOnly"));
    });

    const { pi, calls } = createMockPi();
    const result = await discoverModels(pi, { cacheOnly: true, signal: ac.signal });
    await flushTicks();

    assert.strictEqual(result.error, DISCOVERY_ABORTED_ERROR);
    assert.deepStrictEqual(result.modelIds, []);
    assert.strictEqual(result.count, 0);
    assert.deepStrictEqual(result.sources, { ollama: 0, modelsdev: 0, inference: 0 });
    assert.strictEqual(calls.length, 0);
    assert.strictEqual(fetchCalls, 0);
    assert.strictEqual(readFileSync(cacheFile(), "utf-8"), beforeRaw);
  });

  it("offline mode keeps existing offline behavior and populates modelIds", async () => {
    process.env.PI_OFFLINE = "1";
    const entries: CacheEntry[] = [
      { id: "zz-offline-show", show: validShow, source: "ollama" },
      { id: "zz-offline-md", show: null, source: "modelsdev" },
      { id: "zz-offline-inf", show: null, source: "inference" },
    ];
    writeCache({ timestamp: Date.now() - 2 * CACHE_TTL_MS, models: entries });

    let fetchCalls = 0;
    mock.method(globalThis, "fetch", () => {
      fetchCalls++;
      return Promise.reject(new Error("fetch must not be called offline"));
    });

    const { pi, calls } = createMockPi();
    const result = await discoverModels(pi, { cacheOnly: true });
    await flushTicks();

    assert.strictEqual(result.error, undefined);
    assert.strictEqual(result.count, 3);
    assert.deepStrictEqual(result.sources, { ollama: 1, modelsdev: 1, inference: 1 });
    assert.deepStrictEqual(result.modelIds, ["zz-offline-show", "zz-offline-md", "zz-offline-inf"]);
    assert.strictEqual(calls.length, 1);
    assert.strictEqual(fetchCalls, 0);
  });

  it("offline no-cache error message is unchanged and modelIds is empty", async () => {
    process.env.PI_OFFLINE = "1";
    let fetchCalls = 0;
    mock.method(globalThis, "fetch", () => {
      fetchCalls++;
      return Promise.reject(new Error("fetch must not be called offline"));
    });

    const { pi, calls } = createMockPi();
    const result = await discoverModels(pi, { cacheOnly: true });
    await flushTicks();

    assert.strictEqual(result.count, 0);
    assert.strictEqual(result.error, "Offline mode: no cached models available");
    assert.deepStrictEqual(result.modelIds, []);
    assert.deepStrictEqual(result.sources, { ollama: 0, modelsdev: 0, inference: 0 });
    assert.strictEqual(calls.length, 0);
    assert.strictEqual(fetchCalls, 0);
  });
});
