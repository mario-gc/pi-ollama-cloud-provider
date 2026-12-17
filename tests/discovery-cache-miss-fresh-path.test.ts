/**
 * Discovery tests — cache-miss background refresh on the fresh ollama path.
 *
 * No models.json is seeded, so discovery fetches /v1/models and /api/show.
 * models-dev.json is seeded fresh but older than 24 hours with one other
 * model, making the discovered "new-model" ID trigger a background refresh.
 *
 * discoverModels(pi) must resolve while the models.dev fetch is still pending
 * (non-blocking), fetch models.dev exactly once, and update the disk cache
 * after the deferred response resolves.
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
import type { ModelsDevModelData } from "../extensions/ollama-cloud/fallback.ts";

const OLD_MODELS: Record<string, ModelsDevModelData> = {
  "other-model": {
    name: "Other Model",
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
    limit: { context: 256_000, output: 65_536 },
    modalities: { input: ["text"] },
  },
};

const SHOW_RESPONSE = {
  details: { family: "test", parameter_size: "7b" },
  model_info: { "test.context_length": 131_072 },
  capabilities: ["thinking"],
};

const MODELS_DEV_URL = "https://models.dev/api.json";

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
  tempDir = mkdtempSync(join(tmpdir(), "ollama-disc-cache-miss-fresh-"));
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

describe("discoverModels — fresh path triggers non-blocking background refresh", () => {
  it("resolves before deferred models.dev fetch, fetches once, then updates disk cache", async () => {
    seedModelsDevCache(Date.now() - 25 * 3600 * 1000, OLD_MODELS);

    let resolveModelsDev!: (r: Response) => void;
    let modelsDevPromise: Promise<Response> | undefined;
    let modelsDevCalls = 0;

    const fetchMock = mock.method(globalThis, "fetch", async (input: string | URL | Request) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.endsWith("/v1/models")) {
        return new Response(JSON.stringify({ data: [{ id: "new-model" }] }), { status: 200 });
      }
      if (url.endsWith("/api/show")) {
        return new Response(JSON.stringify(SHOW_RESPONSE), { status: 200 });
      }
      if (url === MODELS_DEV_URL) {
        modelsDevCalls++;
        modelsDevPromise = new Promise<Response>((resolve) => { resolveModelsDev = resolve; });
        return modelsDevPromise;
      }
      throw new Error(`unexpected fetch: ${url}`);
    });

    const { pi, calls } = createMockPi();
    const result = await discoverModels(pi as any);

    // discoverModels resolved while the models.dev fetch is still pending.
    assert.strictEqual(result.error, undefined);
    assert.strictEqual(result.count, 1);
    assert.strictEqual(result.sources.ollama, 1);
    assert.strictEqual(calls.length, 1);
    assert.strictEqual(modelsDevCalls, 1, "models.dev fetch fired once");
    assert.ok(resolveModelsDev, "models.dev fetch is still pending when discovery resolves");

    resolveModelsDev(
      new Response(JSON.stringify({ "ollama-cloud": { models: NEW_MODELS } }), { status: 200 }),
    );

    await Promise.allSettled([modelsDevPromise!]);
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
    assert.strictEqual(modelsDevCalls, 1);

    fetchMock.mock.restore();
  });
});
