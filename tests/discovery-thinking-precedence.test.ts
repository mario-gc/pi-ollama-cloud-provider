/**
 * Discovery tests — /api/show thinking precedence in cached ollama mode.
 *
 * Seeds models.json via writeCache and a fresh models-dev.json disk cache.
 * Covers show-first mapping, malformed show thinking fallback, capability
 * fallback to models.dev, show values [false] disabling thinking, and
 * DEFAULT_MAP when no thinking metadata source is available.
 *
 * node --test runs each file in its own process, so the module-level cache in
 * fallback.ts starts empty and the disk seed is actually read.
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
import { DEFAULT_MAP } from "../extensions/ollama-cloud/thinking-levels.ts";

const MODELS_DEV_DATA: Record<string, ModelsDevModelData> = {
  "precedence-model": {
    name: "Precedence Model",
    reasoning: true,
    limit: { context: 200_000, output: 65_536 },
    modalities: { input: ["text"] },
    reasoning_options: [
      { type: "toggle" },
      { type: "effort", values: ["low", "medium", "high", "max"] },
    ],
  },
  "malformed-show-model": {
    name: "Malformed Show Model",
    reasoning: true,
    limit: { context: 200_000, output: 65_536 },
    modalities: { input: ["text"] },
    reasoning_options: [{ type: "effort", values: ["low", "high"] }],
  },
  "capability-fallback-model": {
    name: "Capability Fallback Model",
    reasoning: true,
    limit: { context: 200_000, output: 65_536 },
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

function findModel(
  calls: Array<{ name: string; config: Record<string, unknown> }>,
  id: string,
): Record<string, unknown> {
  assert.strictEqual(calls.length, 1);
  const models = calls[0].config.models as Array<Record<string, unknown>>;
  const model = models.find((m) => m.id === id);
  assert.ok(model, `model ${id} was registered`);
  return model!;
}

let tempDir: string;
let savedAgentDir: string | undefined;
let savedOffline: string | undefined;

beforeEach(() => {
  tempDir = mkdtempSync(join(tmpdir(), "ollama-disc-thinking-precedence-"));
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

function seedModelsDevCache(models: Record<string, unknown>) {
  const cacheDir = join(tempDir, "cache", "ollama-cloud");
  mkdirSync(cacheDir, { recursive: true });
  writeFileSync(
    join(cacheDir, "models-dev.json"),
    JSON.stringify({ timestamp: Date.now(), models }, null, 2),
  );
}

function showResponse(
  thinking: unknown,
  capabilities: string[] = ["thinking"],
): OllamaShowResponse {
  return {
    details: { family: "test", parameter_size: "7b" },
    model_info: { "test.context_length": 131_072 },
    capabilities,
    ...(thinking === undefined ? {} : { thinking }),
  } as unknown as OllamaShowResponse;
}

describe("discoverModels — cached /api/show thinking precedence", () => {
  it("prefers /api/show thinking over differing models.dev reasoning_options", async () => {
    seedModelsDevCache(MODELS_DEV_DATA);
    const entry: CacheEntry = {
      id: "precedence-model",
      show: showResponse({
        values: [false, "low", "medium", "high", "xhigh"],
        default: "xhigh",
      }),
      source: "ollama",
    };
    writeCache({ timestamp: Date.now(), models: [entry] });

    const fetchMock = mock.method(globalThis, "fetch", async () => {
      throw new Error("unexpected network fetch");
    });

    const { pi, calls } = createMockPi();
    const result = await discoverModels(pi as any);

    assert.strictEqual(result.error, undefined);
    assert.strictEqual(result.count, 1);
    assert.strictEqual(result.sources.ollama, 1);
    const model = findModel(calls, "precedence-model");
    assert.strictEqual(model.reasoning, true);
    assert.deepStrictEqual(model.thinkingLevelMap, {
      off: "none",
      minimal: null,
      low: "low",
      medium: "medium",
      high: "high",
      xhigh: "xhigh",
      max: null,
    });

    assert.strictEqual(fetchMock.mock.calls.length, 0);
    fetchMock.mock.restore();
  });

  it("falls back to models.dev when show.thinking is malformed", async () => {
    seedModelsDevCache(MODELS_DEV_DATA);
    const entry: CacheEntry = {
      id: "malformed-show-model",
      show: showResponse({ values: "high" }),
      source: "ollama",
    };
    writeCache({ timestamp: Date.now(), models: [entry] });

    const fetchMock = mock.method(globalThis, "fetch", async () => {
      throw new Error("unexpected network fetch");
    });

    const { pi, calls } = createMockPi();
    const result = await discoverModels(pi as any);

    assert.strictEqual(result.error, undefined);
    assert.strictEqual(result.count, 1);
    const model = findModel(calls, "malformed-show-model");
    assert.strictEqual(model.reasoning, true);
    assert.deepStrictEqual(model.thinkingLevelMap, {
      off: null,
      minimal: null,
      low: "low",
      medium: null,
      high: "high",
      xhigh: null,
      max: null,
    });

    assert.strictEqual(fetchMock.mock.calls.length, 0);
    fetchMock.mock.restore();
  });

  it("uses models.dev when show capabilities include thinking but thinking metadata is omitted", async () => {
    seedModelsDevCache(MODELS_DEV_DATA);
    const entry: CacheEntry = {
      id: "capability-fallback-model",
      show: showResponse(undefined, ["thinking", "vision"]),
      source: "ollama",
    };
    writeCache({ timestamp: Date.now(), models: [entry] });

    const fetchMock = mock.method(globalThis, "fetch", async () => {
      throw new Error("unexpected network fetch");
    });

    const { pi, calls } = createMockPi();
    await discoverModels(pi as any);

    const model = findModel(calls, "capability-fallback-model");
    assert.strictEqual(model.reasoning, true);
    assert.deepStrictEqual(model.input, ["text", "image"]);
    assert.deepStrictEqual(model.thinkingLevelMap, {
      off: "none",
      minimal: null,
      low: null,
      medium: null,
      high: "high",
      xhigh: null,
      max: null,
    });

    assert.strictEqual(fetchMock.mock.calls.length, 0);
    fetchMock.mock.restore();
  });

  it("treats show thinking [false] as non-reasoning with no thinkingLevelMap", async () => {
    seedModelsDevCache(MODELS_DEV_DATA);
    const entry: CacheEntry = {
      id: "no-thinking-model",
      show: showResponse({ values: [false], default: false }, ["thinking"]),
      source: "ollama",
    };
    writeCache({ timestamp: Date.now(), models: [entry] });

    const fetchMock = mock.method(globalThis, "fetch", async () => {
      throw new Error("unexpected network fetch");
    });

    const { pi, calls } = createMockPi();
    await discoverModels(pi as any);

    const model = findModel(calls, "no-thinking-model");
    assert.strictEqual(model.reasoning, false);
    assert.strictEqual(model.thinkingLevelMap, undefined);

    assert.strictEqual(fetchMock.mock.calls.length, 0);
    fetchMock.mock.restore();
  });

  it("uses DEFAULT_MAP for a thinking model missing from models.dev with no show thinking", async () => {
    seedModelsDevCache(MODELS_DEV_DATA);
    const entry: CacheEntry = {
      id: "missing-thinking-model",
      show: showResponse(undefined, ["thinking"]),
      source: "ollama",
    };
    writeCache({ timestamp: Date.now(), models: [entry] });

    const fetchMock = mock.method(globalThis, "fetch", async () => {
      throw new Error("unexpected network fetch");
    });

    const { pi, calls } = createMockPi();
    await discoverModels(pi as any);

    const model = findModel(calls, "missing-thinking-model");
    assert.strictEqual(model.reasoning, true);
    assert.deepStrictEqual(model.thinkingLevelMap, DEFAULT_MAP);

    assert.strictEqual(fetchMock.mock.calls.length, 0);
    fetchMock.mock.restore();
  });
});
