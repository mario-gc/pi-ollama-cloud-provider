/**
 * Discovery tests — DiscoverResult.staleFallback and modelIds on failure paths.
 *
 * Routes https://models.dev/api.json to 503 and never seeds models-dev.json so
 * module-level modelsDevCache stays unset across tests in this file.
 *
 * Run with: npm test (bare `node --test`)
 */

import { describe, it, beforeEach, afterEach, mock } from "node:test";
import assert from "node:assert";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { discoverModels } from "../extensions/ollama-cloud/discovery.ts";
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

async function flushTicks(): Promise<void> {
  for (let i = 0; i < 6; i++) await new Promise((r) => setImmediate(r));
}

let tempDir: string;
let savedAgentDir: string | undefined;
let savedOffline: string | undefined;

beforeEach(() => {
  tempDir = mkdtempSync(join(tmpdir(), "ollama-disc-stale-flag-"));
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

function installFailureFetch(): { listCalls: number; modelsDevCalls: number } {
  const state = { listCalls: 0, modelsDevCalls: 0 };
  mock.method(globalThis, "fetch", (input: string | URL | Request): Promise<Response> => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    if (url === "https://ollama.com/v1/models") {
      state.listCalls++;
      return Promise.resolve(new Response("service unavailable", { status: 503 }));
    }
    if (url === "https://ollama.com/api/show") {
      throw new Error("unexpected /api/show call");
    }
    if (url === "https://models.dev/api.json") {
      state.modelsDevCalls++;
      return Promise.resolve(new Response("unavailable", { status: 503 }));
    }
    throw new Error("unexpected fetch " + url);
  });
  return state;
}

describe("discoverModels — staleFallback flag and modelIds on failures", () => {
  it("non-forced failure with non-empty stale cache sets staleFallback true, error undefined, and stale modelIds", async () => {
    const entries: CacheEntry[] = [
      { id: "zz-flag-show", show: validShow, source: "ollama" },
      { id: "zz-flag-fb", show: null, source: "inference" },
    ];
    writeCache({ timestamp: Date.now() - 2 * CACHE_TTL_MS, models: entries });
    const beforeRaw = readFileSync(cacheFile(), "utf-8");
    const fetchState = installFailureFetch();

    const { pi, calls } = createMockPi();
    const result = await discoverModels(pi, { allowBackgroundRefresh: false });
    await flushTicks();

    assert.strictEqual(result.staleFallback, true);
    assert.strictEqual(result.error, undefined);
    assert.strictEqual(result.count, 2);
    assert.deepStrictEqual(result.sources, { ollama: 1, modelsdev: 0, inference: 1 });
    assert.deepStrictEqual(result.modelIds, ["zz-flag-show", "zz-flag-fb"]);
    assert.strictEqual(calls.length, 1);
    assert.deepStrictEqual(
      (calls[0].config.models as Array<{ id: string }>).map((m) => m.id),
      ["zz-flag-show", "zz-flag-fb"],
    );
    assert.strictEqual(readFileSync(cacheFile(), "utf-8"), beforeRaw);
    assert.strictEqual(fetchState.listCalls, 1);
    assert.strictEqual(fetchState.modelsDevCalls, 1);
  });

  it("non-forced failure with an empty stale cache sets staleFallback true and registers an empty list", async () => {
    writeCache({ timestamp: Date.now() - 2 * CACHE_TTL_MS, models: [] });
    const beforeRaw = readFileSync(cacheFile(), "utf-8");
    installFailureFetch();

    const { pi, calls } = createMockPi();
    const result = await discoverModels(pi, { allowBackgroundRefresh: false });
    await flushTicks();

    assert.strictEqual(result.staleFallback, true);
    assert.strictEqual(result.error, undefined);
    assert.strictEqual(result.count, 0);
    assert.deepStrictEqual(result.sources, { ollama: 0, modelsdev: 0, inference: 0 });
    assert.deepStrictEqual(result.modelIds, []);
    assert.strictEqual(calls.length, 1);
    assert.deepStrictEqual(calls[0].config.models, []);
    assert.strictEqual(readFileSync(cacheFile(), "utf-8"), beforeRaw);
  });

  it("forced failure leaves staleFallback undefined with error string and empty modelIds", async () => {
    writeCache({
      timestamp: Date.now() - 2 * CACHE_TTL_MS,
      models: [{ id: "zz-forced-stale-flag", show: validShow, source: "ollama" }],
    });
    const beforeRaw = readFileSync(cacheFile(), "utf-8");
    installFailureFetch();

    const { pi, calls } = createMockPi();
    const result = await discoverModels(pi, { force: true, allowBackgroundRefresh: false });
    await flushTicks();

    assert.strictEqual(result.staleFallback, undefined);
    assert.ok(typeof result.error === "string" && result.error.length > 0);
    assert.strictEqual(result.count, 0);
    assert.deepStrictEqual(result.modelIds, []);
    assert.strictEqual(calls.length, 0);
    assert.strictEqual(readFileSync(cacheFile(), "utf-8"), beforeRaw);
  });

  it("no-cache failure leaves staleFallback undefined with error string and empty modelIds", async () => {
    installFailureFetch();

    const { pi, calls } = createMockPi();
    const result = await discoverModels(pi, { allowBackgroundRefresh: false });
    await flushTicks();

    assert.strictEqual(result.staleFallback, undefined);
    assert.ok(typeof result.error === "string" && result.error.length > 0);
    assert.strictEqual(result.count, 0);
    assert.deepStrictEqual(result.modelIds, []);
    assert.strictEqual(calls.length, 0);
    assert.strictEqual(existsSync(cacheFile()), false);
  });
});
