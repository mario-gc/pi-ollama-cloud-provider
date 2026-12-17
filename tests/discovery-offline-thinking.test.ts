/**
 * Discovery tests — offline thinking precedence with cached models.dev data.
 *
 * PI_OFFLINE=1. Seeds models.json with a /api/show entry that has thinking
 * metadata and a show-null modelsdev entry. Seeds models-dev.json with
 * reasoning_options and a distinct limit.output for the show-null model.
 * Mock fetch must never be called, and the show-null model must resolve
 * maxTokens and thinkingLevelMap from the cached models.dev data.
 *
 * Run with: npm test (bare `node --test`)
 */

import { describe, it, beforeEach, afterEach, mock } from "node:test";
import assert from "node:assert";
import { mkdtempSync, rmSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { discoverModels } from "../extensions/ollama-cloud/discovery.ts";
import { writeCache } from "../extensions/ollama-cloud/cache.ts";
import type { CacheEntry, OllamaShowResponse } from "../extensions/ollama-cloud/cache.ts";
import type { ModelsDevModelData } from "../extensions/ollama-cloud/fallback.ts";

const MODELS_DEV_DATA: Record<string, ModelsDevModelData> = {
  "cached-fallback-model": {
    name: "Cached Fallback Model",
    reasoning: true,
    limit: { context: 200_000, output: 123_456 },
    modalities: { input: ["text"] },
    reasoning_options: [{ type: "effort", values: ["none", "high"] }],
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

let tempDir: string;
let savedAgentDir: string | undefined;
let savedOffline: string | undefined;

beforeEach(() => {
  tempDir = mkdtempSync(join(tmpdir(), "ollama-disc-offline-thinking-"));
  savedAgentDir = process.env.PI_CODING_AGENT_DIR;
  savedOffline = process.env.PI_OFFLINE;
  process.env.PI_CODING_AGENT_DIR = tempDir;
  process.env.PI_OFFLINE = "1";
});

afterEach(() => {
  if (savedAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
  else process.env.PI_CODING_AGENT_DIR = savedAgentDir;
  if (savedOffline === undefined) delete process.env.PI_OFFLINE;
  else process.env.PI_OFFLINE = savedOffline;
  rmSync(tempDir, { recursive: true, force: true });
});

function seedModelsDevCache(models: Record<string, unknown>) {
  const cacheDir = join(tempDir, "cache", "ollama-cloud");
  mkdirSync(cacheDir, { recursive: true });
  writeFileSync(
    join(cacheDir, "models-dev.json"),
    JSON.stringify({ timestamp: Date.now() - 8 * 24 * 3600 * 1000, models }, null, 2),
  );
}

describe("discoverModels — offline thinking from cached show and models.dev", () => {
  it("makes zero fetch calls and resolves show and models.dev thinking maps", async () => {
    const show: OllamaShowResponse = {
      details: { family: "test", parameter_size: "7b" },
      model_info: { "test.context_length": 131_072 },
      capabilities: ["thinking"],
      thinking: { values: [false, "low", "high", "xhigh"], default: "high" },
    };
    const entries: CacheEntry[] = [
      { id: "show-thinking-model", show, source: "ollama" },
      { id: "cached-fallback-model", show: null, source: "modelsdev" },
    ];
    writeCache({ timestamp: Date.now(), models: entries });
    seedModelsDevCache(MODELS_DEV_DATA);

    const fetchMock = mock.method(globalThis, "fetch", async (input: string | URL | Request) => {
      const url =
        typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      throw new Error(`unexpected network fetch: ${url}`);
    });

    const { pi, calls } = createMockPi();
    const result = await discoverModels(pi as any);

    assert.strictEqual(result.error, undefined);
    assert.strictEqual(result.count, 2);
    assert.deepStrictEqual(result.sources, { ollama: 1, modelsdev: 1, inference: 0 });
    assert.strictEqual(fetchMock.mock.calls.length, 0, "offline mode must make zero fetch calls");

    assert.strictEqual(calls.length, 1);
    const models = calls[0].config.models as Array<Record<string, unknown>>;

    const showModel = models.find((m) => m.id === "show-thinking-model");
    assert.ok(showModel);
    assert.strictEqual(showModel!.reasoning, true);
    assert.deepStrictEqual(showModel!.thinkingLevelMap, {
      off: "none",
      minimal: null,
      low: "low",
      medium: null,
      high: "high",
      xhigh: "xhigh",
      max: null,
    });

    const fallbackModel = models.find((m) => m.id === "cached-fallback-model");
    assert.ok(fallbackModel);
    assert.strictEqual(fallbackModel!.reasoning, true);
    assert.strictEqual(fallbackModel!.maxTokens, 123_456);
    assert.strictEqual(fallbackModel!.contextWindow, 200_000);
    assert.deepStrictEqual(fallbackModel!.thinkingLevelMap, {
      off: "none",
      minimal: null,
      low: null,
      medium: null,
      high: "high",
      xhigh: null,
      max: null,
    });

    fetchMock.mock.restore();
  });
});
