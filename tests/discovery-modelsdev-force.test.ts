/**
 * Discovery tests — forced models.dev refresh success path.
 *
 * Seeds models-dev.json with a fresh timestamp and old models. Mock fetch to
 * return new payloads. discoverModels(pi, { force: true, mode: "modelsdev" })
 * must fetch live data, register the fresh models, update the disk cache, and
 * perform a second fetch on a second force call (forced refresh is not
 * throttled).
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
  "old-model": {
    name: "Old Model",
    reasoning: false,
    limit: { context: 128_000, output: 32_768 },
    modalities: { input: ["text"] },
  },
};

const PAYLOAD_1: Record<string, ModelsDevModelData> = {
  "fresh-model-1": {
    name: "Fresh Model 1",
    reasoning: true,
    limit: { context: 200_000, output: 65_536 },
    modalities: { input: ["text"] },
  },
};

const PAYLOAD_2: Record<string, ModelsDevModelData> = {
  "fresh-model-2": {
    name: "Fresh Model 2",
    reasoning: true,
    limit: { context: 300_000, output: 32_768 },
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
  tempDir = mkdtempSync(join(tmpdir(), "ollama-disc-modelsdev-force-"));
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

describe("discoverModels — forced models.dev refresh succeeds and is not throttled", () => {
  it("performs a blocking live fetch on each force call and rewrites caches", async () => {
    seedModelsDevCache(Date.now(), OLD_MODELS);

    let payload: Record<string, ModelsDevModelData> = PAYLOAD_1;
    const fetchMock = mock.method(globalThis, "fetch", async () =>
      new Response(JSON.stringify({ "ollama-cloud": { models: payload } }), { status: 200 }),
    );

    const { pi, calls } = createMockPi();

    const result1 = await discoverModels(pi as any, { force: true, mode: "modelsdev" });
    assert.strictEqual(fetchMock.mock.calls.length, 1, "forced refresh performs one live fetch");
    assert.strictEqual(result1.error, undefined);
    assert.strictEqual(result1.count, 1);
    assert.strictEqual(result1.sources.modelsdev, 1);
    assert.strictEqual(calls.length, 1);
    let models = calls[0].config.models as Array<Record<string, unknown>>;
    assert.deepStrictEqual(models.map((m) => m.id), ["fresh-model-1"]);
    let disk = JSON.parse(readFileSync(modelsDevCacheFile(), "utf-8")) as {
      timestamp: number;
      models: Record<string, unknown>;
    };
    assert.deepStrictEqual(disk.models, PAYLOAD_1, "disk cache updated with first payload");

    payload = PAYLOAD_2;
    const result2 = await discoverModels(pi as any, { force: true, mode: "modelsdev" });
    assert.strictEqual(fetchMock.mock.calls.length, 2, "second forced refresh must not be throttled");
    assert.strictEqual(result2.error, undefined);
    assert.strictEqual(result2.count, 1);
    assert.strictEqual(result2.sources.modelsdev, 1);
    assert.strictEqual(calls.length, 2);
    models = calls[1].config.models as Array<Record<string, unknown>>;
    assert.deepStrictEqual(models.map((m) => m.id), ["fresh-model-2"]);
    disk = JSON.parse(readFileSync(modelsDevCacheFile(), "utf-8")) as {
      timestamp: number;
      models: Record<string, unknown>;
    };
    assert.deepStrictEqual(disk.models, PAYLOAD_2, "disk cache updated with second payload");

    fetchMock.mock.restore();
  });
});
