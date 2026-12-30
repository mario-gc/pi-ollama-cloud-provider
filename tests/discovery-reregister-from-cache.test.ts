/**
 * Discovery tests — change-aware cache re-registration.
 *
 * Single process scenario: register models from cache, confirm identical
 * configs skip registration, force-refresh models.dev metadata, then confirm
 * refreshRegisteredModelsFromCache registers once with updated metadata and
 * leaves models.json untouched.
 *
 * Run with: npm test (bare `node --test`)
 */

import { describe, it, beforeEach, afterEach, mock } from "node:test";
import assert from "node:assert";
import { mkdtempSync, rmSync, mkdirSync, writeFileSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import {
  discoverModels,
  refreshRegisteredModelsFromCache,
  resetLastRegisteredModels,
} from "../extensions/ollama-cloud/discovery.ts";
import { writeCache } from "../extensions/ollama-cloud/cache.ts";
import { abortModelsDevRefresh, forceRefreshModelsDevData } from "../extensions/ollama-cloud/fallback.ts";
import type { ModelsDevModelData } from "../extensions/ollama-cloud/fallback.ts";
import type { CacheEntry } from "../extensions/ollama-cloud/cache.ts";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

const validShow = {
  details: { family: "test", parameter_size: "7b" },
  model_info: { "test.context_length": 131072 },
  capabilities: ["thinking"],
};

const OLD_MODELS_DEV: Record<string, ModelsDevModelData> = {
  "zz-md-entry": {
    name: "MD Entry",
    reasoning: false,
    limit: { context: 128_000, output: 32_768 },
    modalities: { input: ["text"] },
  },
};

const NEW_MODELS_DEV: Record<string, ModelsDevModelData> = {
  "zz-md-entry": {
    name: "MD Entry",
    reasoning: true,
    reasoning_options: [{ type: "effort", values: ["none", "low", "high"] }],
    limit: { context: 200_000, output: 65_536 },
    modalities: { input: ["text"] },
  },
};

function cacheDir(): string {
  return join(process.env.PI_CODING_AGENT_DIR!, "cache", "ollama-cloud");
}

function cacheFile(): string {
  return join(cacheDir(), "models.json");
}

function modelsDevFile(): string {
  return join(cacheDir(), "models-dev.json");
}

function seedModelsDev(models: Record<string, unknown>): void {
  mkdirSync(cacheDir(), { recursive: true });
  writeFileSync(modelsDevFile(), JSON.stringify({ timestamp: Date.now(), models }, null, 2));
}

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

let tempDir: string;
let savedAgentDir: string | undefined;
let savedOffline: string | undefined;

beforeEach(() => {
  tempDir = mkdtempSync(join(tmpdir(), "ollama-reregister-from-cache-"));
  savedAgentDir = process.env.PI_CODING_AGENT_DIR;
  savedOffline = process.env.PI_OFFLINE;
  process.env.PI_CODING_AGENT_DIR = tempDir;
  delete process.env.PI_OFFLINE;
});

afterEach(async () => {
  resetLastRegisteredModels();
  abortModelsDevRefresh();
  for (let i = 0; i < 6; i++) await new Promise((r) => setImmediate(r));
  mock.restoreAll();
  if (savedAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
  else process.env.PI_CODING_AGENT_DIR = savedAgentDir;
  if (savedOffline === undefined) delete process.env.PI_OFFLINE;
  else process.env.PI_OFFLINE = savedOffline;
  rmSync(tempDir, { recursive: true, force: true });
});

describe("refreshRegisteredModelsFromCache — change-aware registration", () => {
  it("skips identical configs, registers updated metadata once, and never writes models.json", async () => {
    seedModelsDev(OLD_MODELS_DEV);
    const entries: CacheEntry[] = [
      { id: "zz-md-entry", show: null, source: "modelsdev" },
      { id: "zz-show-entry", show: validShow, source: "ollama" },
    ];
    writeCache({ timestamp: Date.now(), models: entries });
    const modelsJsonBefore = readFileSync(cacheFile(), "utf-8");

    let fetchCalls = 0;
    let fetchPayload: Record<string, unknown> | null = null;
    mock.method(globalThis, "fetch", () => {
      fetchCalls++;
      if (!fetchPayload) return Promise.reject(new Error("unexpected fetch"));
      return Promise.resolve(
        new Response(JSON.stringify({ "ollama-cloud": { models: fetchPayload } }), { status: 200 }),
      );
    });

    const { pi, calls } = createMockPi();
    const result = await discoverModels(pi, { cacheOnly: true, allowBackgroundRefresh: false });
    assert.strictEqual(result.error, undefined);
    assert.strictEqual(calls.length, 1);
    assert.strictEqual(fetchCalls, 0);

    const unchanged = await refreshRegisteredModelsFromCache(pi);
    assert.strictEqual(unchanged, false);
    assert.strictEqual(calls.length, 1, "identical configs cause no registration");

    fetchPayload = NEW_MODELS_DEV;
    const refreshed = await forceRefreshModelsDevData();
    assert.ok(refreshed && refreshed.has("zz-md-entry"));
    assert.strictEqual(fetchCalls, 1);
    assert.strictEqual(readFileSync(cacheFile(), "utf-8"), modelsJsonBefore);

    const changed = await refreshRegisteredModelsFromCache(pi);
    assert.strictEqual(changed, true);
    assert.strictEqual(calls.length, 2);
    assert.strictEqual(fetchCalls, 1, "helper never fetches");
    assert.strictEqual(readFileSync(cacheFile(), "utf-8"), modelsJsonBefore, "models.json unchanged");

    const models = calls[1].config.models as Array<Record<string, unknown>>;
    const mdModel = models.find((model) => model.id === "zz-md-entry")!;
    assert.strictEqual(mdModel.maxTokens, 65_536);
    assert.strictEqual(mdModel.reasoning, true);
    assert.deepStrictEqual(mdModel.thinkingLevelMap, {
      off: "none",
      minimal: null,
      low: "low",
      medium: null,
      high: "high",
      xhigh: null,
      max: null,
    });

    const again = await refreshRegisteredModelsFromCache(pi);
    assert.strictEqual(again, false);
    assert.strictEqual(calls.length, 2);
    assert.strictEqual(fetchCalls, 1);
  });
});
