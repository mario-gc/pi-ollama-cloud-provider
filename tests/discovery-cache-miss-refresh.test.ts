/**
 * Discovery tests — cache-miss background refresh on the cached ollama path.
 *
 * Seeds models-dev.json with a timestamp 25 hours old (fresh under the 7-day
 * TTL, older than the 24-hour miss throttle) and models that do not contain
 * "new-model". Seeds models.json with an entry for "new-model".
 *
 * discoverModels(pi) must resolve while the models.dev fetch is still pending
 * (non-blocking), start exactly one background fetch, and update the disk
 * cache after the fetch resolves.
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

const NEW_MODELS: Record<string, ModelsDevModelData> = {
  ...OLD_MODELS,
  "new-model": {
    name: "New Model",
    reasoning: true,
    limit: { context: 1_048_576, output: 65_536 },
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
  tempDir = mkdtempSync(join(tmpdir(), "ollama-disc-cache-miss-refresh-"));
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

describe("discoverModels — missing model ID triggers non-blocking background refresh", () => {
  it("resolves before the deferred models.dev fetch, fetches once, then updates disk cache", async () => {
    seedModelsDevCache(Date.now() - 25 * 3600 * 1000, OLD_MODELS);

    const entries: CacheEntry[] = [
      { id: "new-model", show: null, source: "inference" },
    ];
    writeCache({ timestamp: Date.now(), models: entries });

    let resolveFetch!: (r: Response) => void;
    const fetchMock = mock.method(
      globalThis,
      "fetch",
      () => new Promise<Response>((resolve) => { resolveFetch = resolve; }),
    );

    const { pi, calls } = createMockPi();
    const result = await discoverModels(pi as any);

    // discoverModels resolved while the fetch is still pending.
    assert.strictEqual(result.error, undefined);
    assert.strictEqual(result.count, 1);
    assert.strictEqual(calls.length, 1);
    assert.strictEqual(fetchMock.mock.calls.length, 1, "background refresh fetch fired once");
    assert.ok(resolveFetch, "models.dev fetch is still pending when discovery resolves");

    resolveFetch(
      new Response(JSON.stringify({ "ollama-cloud": { models: NEW_MODELS } }), { status: 200 }),
    );

    await Promise.allSettled([fetchMock.mock.calls[0].result]);
    await new Promise((r) => setImmediate(r));
    await new Promise((r) => setImmediate(r));

    let updated = false;
    let raw: { timestamp: number; models: Record<string, unknown> } | null = null;
    for (let i = 0; i < 100 && !updated; i++) {
      await new Promise((r) => setTimeout(r, 10));
      raw = JSON.parse(readFileSync(modelsDevCacheFile(), "utf-8"));
      updated = Math.abs(raw!.timestamp - Date.now()) < 5_000 && raw!.models["new-model"] !== undefined;
    }
    assert.ok(updated, "disk cache was refreshed in the background");
    assert.deepStrictEqual(raw!.models, NEW_MODELS, "disk cache holds the fetched models");
    assert.strictEqual(fetchMock.mock.calls.length, 1);

    fetchMock.mock.restore();
  });
});
