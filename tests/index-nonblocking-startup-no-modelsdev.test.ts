/**
 * Index cold-cache tests — factory cache-only startup when models-dev.json is
 * missing.
 *
 * Kept in a separate file because module-level modelsDevCache in fallback.ts
 * persists within a test process; these scenarios must observe a missing
 * models-dev.json and prove the factory registers cached models with disk-only
 * metadata reads and zero fetches (and never writes models.json or
 * models-dev.json).
 *
 * Run with: npm test (bare `node --test`)
 */

import { describe, it, beforeEach, afterEach, mock } from "node:test";
import assert from "node:assert";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import ollamaCloudFactory from "../extensions/ollama-cloud/index.ts";
import { writeCache, CACHE_TTL_MS } from "../extensions/ollama-cloud/cache.ts";
import type { CacheEntry } from "../extensions/ollama-cloud/cache.ts";
import { abortModelsDevRefresh } from "../extensions/ollama-cloud/fallback.ts";
import { abortActiveMenuRefresh } from "../extensions/ollama-cloud/menu.ts";
import {
  abortActiveBackgroundDiscovery,
  trackBackgroundDiscovery,
} from "../extensions/ollama-cloud/discovery.ts";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

const validShow = {
  details: { family: "test", parameter_size: "7b" },
  model_info: { "test.context_length": 131072 },
  capabilities: ["thinking"],
};

type EventHandler = (event?: unknown, ctx?: unknown) => Promise<void> | void;

interface Harness {
  pi: ExtensionAPI;
  registrations: Array<{
    name: string;
    config: Record<string, unknown>;
    models: Array<Record<string, unknown>>;
  }>;
  handlers: Record<string, EventHandler[]>;
}

async function flushTicks(): Promise<void> {
  for (let i = 0; i < 6; i++) await new Promise((r) => setImmediate(r));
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

let tempDir: string;
let savedAgentDir: string | undefined;
let savedOffline: string | undefined;
let harnesses: Harness[] = [];

async function bootFactory(fetchCount: { value: number }): Promise<Harness> {
  mock.method(globalThis, "fetch", () => {
    fetchCount.value++;
    return Promise.reject(new Error("factory must not perform network fetches"));
  });

  const registrations: Harness["registrations"] = [];
  const handlers: Harness["handlers"] = {};
  const piMock = {
    registerProvider(name: string, config: Record<string, unknown>) {
      registrations.push({
        name,
        config,
        models: (config.models as Array<Record<string, unknown>>) ?? [],
      });
    },
    on(event: string, handler: EventHandler) {
      (handlers[event] ??= []).push(handler);
    },
    registerCommand(_name: string, _opts: unknown) {},
  };
  const h: Harness = {
    pi: piMock as unknown as ExtensionAPI,
    registrations,
    handlers,
  };
  harnesses.push(h);
  await ollamaCloudFactory(h.pi);
  return h;
}

beforeEach(() => {
  tempDir = mkdtempSync(join(tmpdir(), "ollama-index-cold-md-"));
  harnesses = [];
  savedAgentDir = process.env.PI_CODING_AGENT_DIR;
  savedOffline = process.env.PI_OFFLINE;
  process.env.PI_CODING_AGENT_DIR = tempDir;
  delete process.env.PI_OFFLINE;
});

afterEach(async () => {
  for (const h of harnesses) {
    for (const handler of h.handlers["session_shutdown"] ?? []) {
      try {
        await handler();
      } catch {
        // ignore cleanup handler errors
      }
    }
  }
  harnesses = [];
  abortActiveBackgroundDiscovery();
  trackBackgroundDiscovery(null);
  abortModelsDevRefresh();
  abortActiveMenuRefresh();
  await flushTicks();
  mock.restoreAll();
  if (savedAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
  else process.env.PI_CODING_AGENT_DIR = savedAgentDir;
  if (savedOffline === undefined) delete process.env.PI_OFFLINE;
  else process.env.PI_OFFLINE = savedOffline;
  rmSync(tempDir, { recursive: true, force: true });
});

describe("index.ts — factory cache-only with missing models-dev.json", () => {
  it("registers stale cached models with disk-only reads, inference fallback, and zero fetches", async () => {
    const entries: CacheEntry[] = [
      { id: "zz-cold-show", show: validShow, source: "ollama" },
      { id: "deepseek-v4-cold-fb", show: null, source: "inference" },
    ];
    writeCache({ timestamp: Date.now() - 2 * CACHE_TTL_MS, models: entries });
    const beforeRaw = readFileSync(cacheFile(), "utf-8");

    const fetchCount = { value: 0 };
    const h = await bootFactory(fetchCount);
    await flushTicks();

    assert.strictEqual(h.registrations.length, 1);
    const models = h.registrations[0].models;
    assert.deepStrictEqual(models.map((m) => m.id), ["zz-cold-show", "deepseek-v4-cold-fb"]);
    assert.strictEqual(models[1].contextWindow, 1_048_576);
    assert.strictEqual(models[1].maxTokens, 65_536);
    assert.strictEqual(models[1].reasoning, true);
    assert.strictEqual(fetchCount.value, 0);
    assert.strictEqual(existsSync(modelsDevFile()), false);
    assert.strictEqual(readFileSync(cacheFile(), "utf-8"), beforeRaw);
  });

  it("registers fresh cached models with inference fallback and zero fetches", async () => {
    writeCache({
      timestamp: Date.now(),
      models: [{ id: "zz-cold-fresh", show: null, source: "inference" }],
    });
    const beforeRaw = readFileSync(cacheFile(), "utf-8");

    const fetchCount = { value: 0 };
    const h = await bootFactory(fetchCount);
    await flushTicks();

    assert.strictEqual(h.registrations.length, 1);
    const models = h.registrations[0].models;
    assert.strictEqual(models.length, 1);
    assert.strictEqual(models[0].id, "zz-cold-fresh");
    assert.strictEqual(models[0].contextWindow, 128_000);
    assert.strictEqual(models[0].maxTokens, 32_768);
    assert.strictEqual(fetchCount.value, 0);
    assert.strictEqual(existsSync(modelsDevFile()), false);
    assert.strictEqual(readFileSync(cacheFile(), "utf-8"), beforeRaw);
  });

  it("registers nothing and creates no cache directory when models.json is absent", async () => {
    const fetchCount = { value: 0 };
    const h = await bootFactory(fetchCount);
    await flushTicks();

    assert.strictEqual(h.registrations.length, 0);
    assert.strictEqual(fetchCount.value, 0);
    assert.strictEqual(existsSync(join(tempDir, "cache")), false);
    assert.strictEqual(existsSync(cacheFile()), false);
  });

  it("offline factory registers cached models with zero fetches when models-dev.json is missing", async () => {
    process.env.PI_OFFLINE = "1";
    writeCache({
      timestamp: Date.now() - 2 * CACHE_TTL_MS,
      models: [{ id: "zz-cold-offline", show: validShow, source: "ollama" }],
    });
    const beforeRaw = readFileSync(cacheFile(), "utf-8");

    const fetchCount = { value: 0 };
    const h = await bootFactory(fetchCount);
    await flushTicks();

    assert.strictEqual(h.registrations.length, 1);
    assert.deepStrictEqual(h.registrations[0].models.map((m) => m.id), ["zz-cold-offline"]);
    assert.strictEqual(fetchCount.value, 0);
    assert.strictEqual(existsSync(modelsDevFile()), false);
    assert.strictEqual(readFileSync(cacheFile(), "utf-8"), beforeRaw);
  });
});
